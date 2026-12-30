// The host launcher's guards, against a stub `docker`: no container, no browser, so it runs on any host (macOS CI too).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { PNG } from "pngjs";

const RUN = path.resolve("host/run.sh");
const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "vk-launcher-")));

const STUB = readFileSync(path.resolve("test/stub-docker.sh"), "utf8");

function repo(name) {
  const dir = path.join(tmp, name);
  mkdirSync(path.join(dir, "visual"), { recursive: true });
  writeFileSync(path.join(dir, "visual/scenes.json"), "{}\n");
  const git = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "docker"), STUB);
  chmodSync(path.join(bin, "docker"), 0o755);
  return { dir, bin, log: path.join(dir, "docker.log") };
}

/** Runs the launcher in `r`; `shims` are extra executables (name -> script) placed ahead of the real tools. */
function run(r, args, { env = {}, shims = {} } = {}) {
  for (const [name, body] of Object.entries(shims)) {
    writeFileSync(path.join(r.bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(path.join(r.bin, name), 0o755);
  }
  const res = spawnSync("bash", [RUN, ...args], {
    cwd: r.dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${r.bin}:${process.env.PATH}`, VISUAL_KIT_IMAGE: "stub", STUB_LOG: r.log, ...env },
  });
  return { ...res, out: `${res.stdout}${res.stderr}` };
}

const dockerCalls = (r) => log(r).split("\n").filter((l) => l.startsWith("run ") && l.includes(" capture ")).join("\n");

const log = (r) => {
  try {
    return readFileSync(r.log, "utf8");
  } catch {
    return "";
  }
};

// A demo that outlives its run must fail the test, not stall the job.
describe("launcher guards", { timeout: 60_000 }, () => {
  test("an unknown mode prints the usage", () => {
    const res = run(repo("usage"), ["bogus"]);
    assert.notEqual(res.status, 0);
    assert.match(res.out, /usage: run\.sh/);
  });

  test("--out is refused when it is / , the repository, a parent of it or inside .git", () => {
    const r = repo("out-guards");
    for (const out of ["/", ".", "..", "a/../..", ".git/x"]) {
      const res = run(r, ["landing", "--out", out]);
      assert.notEqual(res.status, 0, out);
      assert.match(res.out, /refusing --out/, out);
    }
  });

  test("an audit slug must look like YYYY-MM-scope-topic", () => {
    const r = repo("slug");
    for (const slug of ["", "2026-10", "2026-1-x", "2026-10-Bad", "../x"]) {
      const res = run(r, ["audit", ...(slug ? ["--slug", slug] : [])]);
      assert.notEqual(res.status, 0, slug);
      assert.match(res.out, /audit needs --slug|slug must look like/, slug);
    }
  });

  test("a check never writes into a folder it did not create, unless --force", () => {
    const r = repo("claim");
    mkdirSync(path.join(r.dir, "mine"));
    writeFileSync(path.join(r.dir, "mine/precious.txt"), "x");
    const refused = run(r, ["check", "--out", "mine", "--base", "nope"]);
    assert.match(refused.out, /not written by visual-kit/);
    const forced = run(r, ["check", "--out", "mine", "--base", "nope", "--force"]);
    assert.doesNotMatch(forced.out, /not written by visual-kit/);
    assert.match(forced.out, /no merge base with nope/);
  });
});

describe("launcher portability", { timeout: 60_000 }, () => {
  // BSD realpath has no -m and macOS has no sha256sum: the shims make the Linux tools behave that way.
  // Each shim leaves a marker, so a test can tell the fallback ran rather than the GNU tool.
  const bsd = (r) => ({ realpath: `echo realpath >>"${r.dir}/shim.log"; exit 1`, sha256sum: `echo sha256sum >>"${r.dir}/shim.log"; exit 127` });
  const shimLog = (r) => readFileSync(path.join(r.dir, "shim.log"), "utf8");

  test("the guards still hold without GNU realpath -m, and the fallback is what ran", () => {
    const r = repo("bsd-guards");
    for (const out of ["/", "a/../..", ".git/x"]) {
      assert.match(run(r, ["landing", "--out", out], { shims: bsd(r) }).out, /refusing --out/, out);
    }
    assert.match(shimLog(r), /realpath/);
  });

  test("an --out that is a symlink to the repository (or into .git) is refused without GNU realpath", () => {
    const r = repo("bsd-symlink");
    symlinkSync(r.dir, path.join(tmp, "link-to-repo"));
    symlinkSync(path.join(r.dir, ".git"), path.join(r.dir, "link-to-git"));
    mkdirSync(path.join(r.dir, "real-out"));
    symlinkSync(path.join(r.dir, "real-out"), path.join(r.dir, "link-to-out"));
    for (const out of [path.join(tmp, "link-to-repo"), path.join(tmp, "link-to-repo/visual/.."), "link-to-git/x"]) {
      assert.match(run(r, ["landing", "--out", out], { shims: bsd(r) }).out, /refusing --out/, out);
    }
    // A symlink to an ordinary folder is fine, and not-yet-existing leaves under it too.
    assert.doesNotMatch(run(r, ["landing", "--out", "link-to-out/new/leaf"], { shims: bsd(r) }).out, /refusing --out/);
  });

  test("the cache key is the same with shasum as with sha256sum", () => {
    const r = repo("key");
    const env = { XDG_CACHE_HOME: path.join(r.dir, "cache") };
    // The base capture mounts its cache folder (<root>/<key>) at /out; the stub demo needs no app, so the run reaches it.
    const cacheMount = () => log(r).match(/-v (\S+\/cache\/visual-kit\/\S+):\/out/)?.[1];
    run(r, ["check", "--base", "main"], { env });
    const gnu = cacheMount();
    assert.ok(gnu, log(r));
    writeFileSync(r.log, "");
    run(r, ["check", "--base", "main"], { env, shims: bsd(r) });
    assert.match(shimLog(r), /sha256sum/);
    assert.equal(cacheMount(), gnu);
  });
});

describe("launcher cache key", { timeout: 60_000 }, () => {
  test("a listed file invalidates the cached base, an unlisted one does not", () => {
    const r = repo("cache-key-files");
    writeFileSync(path.join(r.dir, "lock.txt"), "one\n");
    writeFileSync(path.join(r.dir, "other.txt"), "one\n");
    const env = { XDG_CACHE_HOME: path.join(r.dir, "cache"), STUB_KEY_FILES: "lock.txt missing.txt" };
    const cacheFor = () => {
      writeFileSync(r.log, "");
      run(r, ["check", "--base", "main"], { env });
      return log(r).match(/-v (\S+\/cache\/visual-kit\/\S+):\/out/)?.[1];
    };
    const first = cacheFor();
    assert.ok(first, log(r));
    assert.equal(cacheFor(), first, "nothing changed: same key");
    writeFileSync(path.join(r.dir, "other.txt"), "two\n");
    assert.equal(cacheFor(), first, "an unlisted file does not matter");
    writeFileSync(path.join(r.dir, "lock.txt"), "two\n");
    const changed = cacheFor();
    assert.notEqual(changed, first, "a listed file changed: a new base");
    writeFileSync(path.join(r.dir, "missing.txt"), "now here\n");
    assert.notEqual(cacheFor(), changed, "a listed file that appears counts too");
  });
});

describe("launcher: a check of the merge base itself", { timeout: 60_000 }, () => {
  const captures = (r) => log(r).split("\n").filter((l) => l.includes(" capture check ")).length;
  // A clean tree: the launcher's own files (stub log, bin, cache) are ignored, as visual/.out is in a real repo.
  const clean = (name) => {
    const r = repo(name);
    writeFileSync(path.join(r.dir, ".gitignore"), "bin/\ndocker.log*\ncache/\nvisual/.out/\n");
    spawnSync("git", ["add", ".gitignore"], { cwd: r.dir });
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ignore"], { cwd: r.dir });
    return r;
  };
  const env = (r, extra = {}) => ({ XDG_CACHE_HOME: path.join(r.dir, "cache"), STUB_WRITE_PNG: "1", ...extra });

  test("renders once and uses the base render as the head", () => {
    const r = clean("at-base-clean");
    const res = run(r, ["check", "--base", "main"], { env: env(r) });
    assert.match(res.out, /its base render is the head/, res.out);
    assert.equal(captures(r), 1, log(r));
    assert.ok(existsSync(path.join(r.dir, "visual/.out/check/head/a.png")), "the base's shot is the head's");
  });

  test("a changed tracked file still renders the head", () => {
    const r = clean("at-base-dirty");
    writeFileSync(path.join(r.dir, "visual/scenes.json"), "{ }\n");
    const res = run(r, ["check", "--base", "main"], { env: env(r) });
    assert.doesNotMatch(res.out, /its base render is the head/);
    assert.match(res.out, /the tree has changes \(visual\/scenes\.json\)/);
    assert.equal(captures(r), 2, log(r));
  });

  test("--repeat still captures the tree itself", () => {
    const r = clean("at-base-repeat");
    const res = run(r, ["check", "--base", "main", "--repeat", "2"], { env: env(r) });
    assert.doesNotMatch(res.out, /its base render is the head/);
    assert.equal(captures(r), 3, log(r));
  });

  test("a base where a scene failed is not reused as the head", () => {
    const r = clean("at-base-failed");
    const res = run(r, ["check", "--base", "main"], { env: env(r, { STUB_FAIL_CAPTURE: "shots" }) });
    assert.doesNotMatch(res.out, /its base render is the head/, res.out);
    assert.equal(captures(r), 2, log(r));
  });
});

describe("launcher: a narrowed check and a full cached base", { timeout: 60_000 }, () => {
  const NAMES = ["home", "cases", "case-detail", "settings"];
  const SHOTS = NAMES.map((n) => `${n}.desktop.dark.png`).join(" ");
  const png = path.join(tmp, "shot.png");
  writeFileSync(png, PNG.sync.write(new PNG({ width: 2, height: 2 })));
  const config = JSON.stringify({
    demo: { start: "true", url: "http://127.0.0.1:1" },
    scenes: [
      { name: "home", path: "/" },
      { name: "cases", path: "/cases" },
      { name: "case-detail", path: "/cases/ADV-1" },
      { name: "settings", path: "/settings" },
    ],
  });
  const git = (r, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: r.dir, encoding: "utf8" });
  const commit = (r, file) => {
    writeFileSync(path.join(r.dir, file), "x\n");
    git(r, "add", file);
    git(r, "commit", "-qm", file);
  };
  const setup = (name) => {
    const r = repo(name);
    writeFileSync(path.join(r.dir, "visual/scenes.json"), config);
    writeFileSync(path.join(r.dir, ".gitignore"), "bin/\ndocker.log*\ncache/\nvisual/.out/\n");
    git(r, "add", "-A");
    git(r, "commit", "-qm", "scenes");
    return r;
  };
  const env = (r, extra = {}) => ({ XDG_CACHE_HOME: path.join(r.dir, "cache"), STUB_WRITE_PNG: "1", STUB_PNG: png, STUB_SHOTS: SHOTS, STUB_CLI: path.resolve("bin/visual-kit.mjs"), STUB_REAL_COMPARE: "1", ...extra });
  const fileFull = (r) => {
    const res = run(r, ["check", "--base", "main"], { env: env(r, { CACHE_HEAD: "1" }) });
    assert.equal(res.status, 0, res.out);
    writeFileSync(r.log, "");
  };
  const narrowed = (r, routes, { base = "main", args = [], extra = {} } = {}) => {
    writeFileSync(r.log, "");
    return run(r, ["check", "--base", base, "--routes", routes, ...args], { env: env(r, extra) });
  };
  const out = (r, ...p) => path.join(r.dir, "visual/.out/check", ...p);
  const scenesIn = (r, dir) => readdirSync(out(r, dir)).filter((f) => f.endsWith(".png")).map((f) => f.split(".")[0]).sort();
  const reported = (r) => JSON.parse(readFileSync(out(r, "report/summary.json"), "utf8"));
  const captureCalls = (r) => dockerCalls(r).split("\n").filter(Boolean);
  const entries = (r) => {
    const root = path.join(r.dir, "cache/visual-kit");
    return readdirSync(path.join(root, readdirSync(root)[0])).filter((f) => f !== "lock").sort();
  };

  const fullShots = (r, key) => {
    const root = path.join(r.dir, "cache/visual-kit");
    return readdirSync(path.join(root, readdirSync(root)[0], key, "shots")).filter((f) => f.endsWith(".png")).length;
  };

  test("a --routes list with no entry is a full check", () => {
    const r = setup("narrow-comma");
    const res = run(r, ["check", "--base", "main", "--routes", " , "], { env: env(r, { CACHE_HEAD: "1" }) });
    assert.equal(res.status, 0, res.out);
    assert.doesNotMatch(res.out, /narrows this render/);
    assert.ok(existsSync(out(r, "cached-head")));
  });

  test("reuses the full render and compares only the selected scenes", () => {
    const r = setup("narrow-pr");
    fileFull(r);
    commit(r, "app.txt"); // a pull request: the app changed, nothing the cache key sees did
    // The head renders what the routes select, as the runner would.
    const res = narrowed(r, "/cases,settings", { base: "HEAD~1", extra: { STUB_SHOTS: "cases.desktop.dark.png case-detail.desktop.dark.png settings.desktop.dark.png" } });
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /^visual-kit: reusing the cached base \([0-9a-f]+\)$/m, res.out);
    assert.equal(captureCalls(r).length, 1, log(r));
    assert.match(captureCalls(r)[0], /--out \/out\/head /);
    assert.deepEqual(scenesIn(r, "base"), ["case-detail", "cases", "settings"]);
    const s = reported(r);
    assert.deepEqual(s.entries.map((e) => e.scene).sort(), ["case-detail", "cases", "settings"]);
    assert.deepEqual([s.same, s.removed, s.new], [3, 0, 0]);
    assert.equal(fullShots(r, entries(r)[0]), NAMES.length, "the full entry is read, never cut down");
  });

  test("a selected scene the full render lacks is new", () => {
    const r = setup("narrow-new");
    const res1 = run(r, ["check", "--base", "main"], { env: env(r, { CACHE_HEAD: "1", STUB_SHOTS: "home.desktop.dark.png" }) });
    assert.equal(res1.status, 0, res1.out);
    commit(r, "app.txt");
    const res = narrowed(r, "home,settings", { base: "HEAD~1", extra: { STUB_SHOTS: "home.desktop.dark.png settings.desktop.dark.png" } });
    assert.equal(res.status, 0, res.out);
    const s = reported(r);
    assert.deepEqual(s.entries.map((e) => `${e.scene}:${e.result}`).sort(), ["home:same", "settings:new"]);
  });

  test("on the merge base itself the head is the selected part of the full render", () => {
    const r = setup("narrow-same-tree");
    fileFull(r);
    const res = narrowed(r, "home", { extra: { CACHE_HEAD: "1" } });
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /its base render is the head/);
    assert.equal(captureCalls(r).length, 0, log(r));
    assert.deepEqual(scenesIn(r, "head"), ["home"]);
    assert.match(res.out, /--routes narrows this render/);
    assert.ok(!existsSync(out(r, "cached-head")), "a narrowed check files nothing");
  });

  test("a route that selects no scene fails instead of comparing nothing", () => {
    const r = setup("narrow-typo");
    fileFull(r);
    const res = narrowed(r, "setings");
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /no scene matches/);
  });

  test("with no entry at all the base is captured for the selected routes", () => {
    const r = setup("narrow-cold");
    commit(r, "app.txt");
    const res = narrowed(r, "home", { base: "HEAD~1", extra: { STUB_SHOTS: "home.desktop.dark.png" } });
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /capturing the base/);
    assert.equal(captureCalls(r).length, 2, log(r));
    for (const c of captureCalls(r)) assert.match(c, /--routes home/);
    assert.doesNotMatch(log(r), / narrow /);
  });

  test("the entry of exactly these routes is preferred, and --fresh leaves the full render alone", () => {
    const r = setup("narrow-exact");
    fileFull(r);
    const [full] = entries(r);
    commit(r, "app.txt");
    const one = { STUB_SHOTS: "home.desktop.dark.png" };
    const fresh = narrowed(r, "home", { base: "HEAD~1", args: ["--fresh"], extra: one });
    assert.match(fresh.out, /capturing the base/, fresh.out);
    assert.equal(entries(r).length, 2, "filed under its own key");
    assert.equal(fullShots(r, full), NAMES.length);
    const again = narrowed(r, "home", { base: "HEAD~1", extra: one });
    assert.match(again.out, /reusing the cached base/, again.out);
    assert.doesNotMatch(log(r), / narrow /);
  });

  test("CACHE_HEAD with --routes says so and files nothing", () => {
    const r = setup("narrow-cache-head");
    commit(r, "app.txt");
    const res = narrowed(r, "home", { base: "HEAD~1", extra: { CACHE_HEAD: "1", STUB_SHOTS: "home.desktop.dark.png" } });
    assert.equal(res.status, 0, res.out);
    assert.match(res.stderr, /CACHE_HEAD is set, but --routes narrows this render/);
    assert.equal(entries(r).length, 1, "only the narrowed base");
    assert.ok(!existsSync(out(r, "cached-head")));
  });
});

describe("launcher CACHE_HEAD", { timeout: 60_000 }, () => {
  const captures = (r) => log(r).split("\n").filter((l) => l.includes(" capture check ")).length;
  const git = (r, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: r.dir, encoding: "utf8" });
  // A clean repo with a second commit: HEAD is checked against its parent, as a push to the default branch is.
  const twoCommits = (name) => {
    const r = repo(name);
    writeFileSync(path.join(r.dir, ".gitignore"), "bin/\ndocker.log*\ncache/\nvisual/.out/\n");
    writeFileSync(path.join(r.dir, "app.txt"), "two\n");
    git(r, "add", "-A");
    git(r, "commit", "-qm", "two");
    return r;
  };
  const env = (r, extra = {}) => ({ XDG_CACHE_HOME: path.join(r.dir, "cache"), STUB_WRITE_PNG: "1", CACHE_HEAD: "1", ...extra });

  test("files the head render as the base of its own commit", () => {
    const r = twoCommits("cache-head");
    const first = run(r, ["check", "--base", "HEAD~1"], { env: env(r) });
    assert.equal(first.status, 0, first.out);
    assert.match(first.out, /cached this commit's render/, first.out);
    const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: r.dir, encoding: "utf8" }).stdout.trim();
    assert.equal(readFileSync(path.join(r.dir, "visual/.out/check/cached-head"), "utf8").trim(), sha, "the marker names the commit");
    assert.equal(captures(r), 2, log(r));
    // The next check starting from this commit (a pull request branching from it) finds the render.
    const next = run(r, ["check", "--base", "main"], { env: env(r, { CACHE_HEAD: "0" }) });
    assert.match(next.out, /reusing the cached base/, next.out);
    assert.match(next.out, /its base render is the head/, next.out);
    assert.equal(captures(r), 2, "no new render: " + log(r));
  });

  test("a tree with changes is not cached", () => {
    const r = twoCommits("cache-head-dirty");
    writeFileSync(path.join(r.dir, "app.txt"), "changed\n");
    const res = run(r, ["check", "--base", "HEAD~1"], { env: env(r) });
    assert.doesNotMatch(res.out, /cached this commit's render/);
    assert.match(res.out, /the tree has changes \(app\.txt\); this render is not cached/, res.out);
    assert.ok(!existsSync(path.join(r.dir, "visual/.out/check/cached-head")), "no marker");
  });

  test("a render the --repeat captures disagree on is not cached", () => {
    const r = twoCommits("cache-head-unstable");
    const res = run(r, ["check", "--base", "HEAD~1", "--repeat", "2"], { env: env(r, { STUB_UNSTABLE_RC: "4" }) });
    assert.doesNotMatch(res.out, /cached this commit's render/, res.out);
    assert.match(res.out, /the --repeat captures did not agree/, res.out);
    assert.ok(!existsSync(path.join(r.dir, "visual/.out/check/cached-head")), "no marker");
    const entries = readdirSync(path.join(r.dir, "cache/visual-kit"), { recursive: true }).filter((f) => f.endsWith("complete"));
    assert.equal(entries.length, 1, "only the base entry: " + entries.join(", "));
  });

  test("a head that is the base render gets the marker too", () => {
    const r = twoCommits("cache-head-same-tree");
    const res = run(r, ["check", "--base", "main"], { env: env(r) });
    assert.match(res.out, /its base render is the head/, res.out);
    const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: r.dir, encoding: "utf8" }).stdout.trim();
    assert.equal(readFileSync(path.join(r.dir, "visual/.out/check/cached-head"), "utf8").trim(), sha);
  });

  test("a leftover staging folder is dropped by the next check", () => {
    const r = twoCommits("cache-head-tmp");
    run(r, ["check", "--base", "HEAD~1"], { env: env(r) });
    const root = path.join(r.dir, "cache/visual-kit");
    const [slot] = readdirSync(root).filter((d) => !d.startsWith("lock"));
    mkdirSync(path.join(root, slot, "deadbeef.tmp/shots"), { recursive: true });
    run(r, ["check", "--base", "HEAD~1"], { env: env(r) });
    assert.ok(!existsSync(path.join(root, slot, "deadbeef.tmp")), "the .tmp is gone");
  });

  test("a head where a scene failed is not cached", () => {
    const r = twoCommits("cache-head-failed");
    const res = run(r, ["check", "--base", "HEAD~1"], { env: env(r, { STUB_FAIL_CAPTURE: "head" }) });
    assert.doesNotMatch(res.out, /cached this commit's render/, res.out);
    assert.match(res.out, /a scene failed to render/, res.out);
  });

  test("without CACHE_HEAD nothing extra is cached", () => {
    const r = twoCommits("cache-head-off");
    const res = run(r, ["check", "--base", "HEAD~1"], { env: env(r, { CACHE_HEAD: "" }) });
    assert.doesNotMatch(res.out, /cached this commit's render|not cached/, res.out);
  });
});

describe("launcher cache key: the image", { timeout: 60_000 }, () => {
  test("a rebuild of the same image keeps the cached base, a different image does not", () => {
    // The key shows as the cache folder the base capture is mounted at. The stub's capture writes no shot, so the
    // launcher drops the empty base and a "reusing the cached base" line can never appear here: compare the folder.
    const r = repo("cache-key-image");
    const cacheFor = (extra) => {
      writeFileSync(r.log, "");
      run(r, ["check", "--base", "main"], { env: { XDG_CACHE_HOME: path.join(r.dir, "cache"), ...extra } });
      return log(r).match(/-v (\S+\/cache\/visual-kit\/\S+):\/out/)?.[1];
    };
    const first = cacheFor({ STUB_IMAGE_ID: "sha256:build-one" });
    assert.ok(first, log(r));
    assert.equal(cacheFor({ STUB_IMAGE_ID: "sha256:build-two" }), first, "a fresh build of the same FROM: same key");
    assert.notEqual(
      cacheFor({ STUB_IMAGE_ID: "sha256:build-two", STUB_IMAGE_CONTENT: '["sha256:other-layer"]{}' }),
      first,
      "other layers: a new base",
    );
  });
});

describe("launcher --repeat", { timeout: 60_000 }, () => {
  const headCaptures = (r) => log(r).split("\n").filter((l) => l.includes(" capture check ") && l.includes("/out/") && !l.includes("/shots")).length;
  const env = (r, extra = {}) => ({ XDG_CACHE_HOME: path.join(r.dir, "cache"), ...extra });

  test("captures the tree again N-1 times and holds each run against the first", () => {
    const r = repo("repeat");
    const res = run(r, ["check", "--base", "main", "--repeat", "3"], { env: env(r) });
    assert.equal(res.status, 0, res.out);
    assert.equal(headCaptures(r), 3, log(r));
    assert.match(log(r), /--out \/out\/repeat-2/);
    assert.match(log(r), /--out \/out\/repeat-3/);
    assert.match(log(r), /compare --base \/out\/head --head \/out\/repeat-2 --out \/out\/determinism-2 --config visual\/scenes\.json --fail-on-unstable/);
    assert.match(log(r), /compare --base \/out\/head --head \/out\/repeat-3 /);
  });

  test("a capture that does not repeat exits 4 and says so, whatever the verdict was", () => {
    const r = repo("repeat-unstable");
    const res = run(r, ["check", "--base", "main"], { env: env(r, { REPEAT: "2", STUB_UNSTABLE_RC: "4" }) });
    assert.equal(res.status, 4, res.out);
    assert.match(res.out, /not deterministic/);
  });

  test("without --repeat nothing is captured twice and no determinism compare runs", () => {
    const r = repo("repeat-off");
    const res = run(r, ["check", "--base", "main"], { env: env(r, { STUB_UNSTABLE_RC: "4" }) });
    assert.equal(res.status, 0, res.out);
    assert.doesNotMatch(log(r), /fail-on-unstable|repeat-2/);
  });

  test("an unrelated REPEAT in the environment does not break the other modes", () => {
    const r = repo("repeat-env");
    const res = run(r, ["landing", "--out", "out"], { env: env(r, { REPEAT: "yes" }) });
    assert.doesNotMatch(res.out, /whole number|check mode/);
    const checked = run(r, ["check", "--base", "main"], { env: env(r, { REPEAT: "yes" }) });
    assert.equal(checked.status, 0, checked.out);
    assert.match(checked.out, /ignoring REPEAT="yes"/);
    assert.match(run(r, ["check", "--repeat", "yes"]).out, /must be a whole number/);
  });

  test("a scene that fails only on a repeat is not blamed on the first run, and the compare still decides", () => {
    const r = repo("repeat-fail");
    // The stub fails every capture into repeat-2 and leaves no shot there.
    const res = run(r, ["check", "--base", "main", "--repeat", "2"], { env: env(r, { STUB_FAIL_CAPTURE: "repeat-2", STUB_UNSTABLE_RC: "4" }) });
    assert.equal(res.status, 4, res.out);
    assert.doesNotMatch(res.out, /failed to render on the working tree/);
  });

  test("a bad count, and --repeat outside check, are refused", () => {
    const r = repo("repeat-bad");
    for (const bad of ["0", "x", "2x", "100", ""]) assert.match(run(r, ["check", "--repeat", bad]).out, /must be a whole number/, bad);
    assert.match(run(r, ["landing", "--out", "out", "--repeat", "2"]).out, /for the check mode/);
  });
});

describe("launcher baseHarness", { timeout: 60_000 }, () => {
  // The stub's demo copies what it finds in the harness folder, so the file shows which side's copy the base was rendered with.
  const setup = (name) => {
    const r = repo(name);
    mkdirSync(path.join(r.dir, "harness"));
    mkdirSync(path.join(r.dir, "app"));
    writeFileSync(path.join(r.dir, "harness/seed.txt"), "base\n");
    writeFileSync(path.join(r.dir, "harness/gone.txt"), "only in base\n");
    writeFileSync(path.join(r.dir, "app/page.txt"), "base app\n");
    const git = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: r.dir, encoding: "utf8" });
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("branch", "base");
    // The PR: a harness fix, a new harness file, a removed one and an app change.
    writeFileSync(path.join(r.dir, "harness/seed.txt"), "head\n");
    writeFileSync(path.join(r.dir, "harness/new.txt"), "new in head\n");
    spawnSync("rm", [path.join(r.dir, "harness/gone.txt")]);
    writeFileSync(path.join(r.dir, "app/page.txt"), "head app\n");
    const seen = path.join(r.dir, "seen.log");
    const env = { XDG_CACHE_HOME: path.join(r.dir, "cache"), STUB_DEMO_PREFIX: `{ cat harness/seed.txt app/page.txt harness/new.txt harness/gone.txt; } >>${seen} 2>&1;`, STUB_BASE_HARNESS: "harness" };
    return { r, env, seen };
  };
  const seenBy = (seen) => readFileSync(seen, "utf8");

  test("the base is rendered with the head's copy of the listed paths and the merge base's app", () => {
    const { r, env, seen } = setup("base-harness");
    run(r, ["check", "--base", "base"], { env });
    const first = seenBy(seen).split("\n");
    // The base demo is the first to start: seed (head's), app (base's), new (head's), gone (absent: removed in head).
    assert.deepEqual(first.slice(0, 3), ["head", "base app", "new in head"]);
    assert.match(first[3], /gone\.txt.*No such file/);
  });

  test("without baseHarness the base is the merge base's tree, harness included", () => {
    const { r, env, seen } = setup("base-harness-off");
    run(r, ["check", "--base", "base"], { env: { ...env, STUB_BASE_HARNESS: "" } });
    // The base demo's lines (it starts first). Only which lines, not their order: cat's error for the missing file and
    // the next file's content go to one log through two streams, and coreutils builds differ in how they interleave.
    const base = seenBy(seen).split("\n").slice(0, 4);
    for (const line of ["base", "base app", "only in base"]) assert.ok(base.includes(line), `${line} in:\n${base.join("\n")}`);
    assert.ok(base.some((l) => /harness\/new\.txt.*No such file/.test(l)), base.join("\n"));
  });

  test("a dependency link inside a listed path survives, and a path that matches nothing is called out", () => {
    const { r, env, seen } = setup("base-harness-deps");
    mkdirSync(path.join(r.dir, "harness/deps"));
    writeFileSync(path.join(r.dir, "harness/deps/marker.txt"), "dep\n");
    writeFileSync(path.join(r.dir, ".gitignore"), "harness/deps\n");
    const res = run(r, ["check", "--base", "base"], { env: { ...env, STUB_BASE_DEPS: "harness/deps", STUB_BASE_HARNESS: "harness typo", STUB_DEMO_PREFIX: `cat harness/deps/marker.txt >>${seen} 2>&1;` } });
    // The base demo starts first: its line, not the head demo's, shows whether the dependency link survived.
    assert.equal(seenBy(seen).split("\n")[0], "dep", res.out);
    assert.match(res.out, /baseHarness "typo" matches no file/);
    assert.doesNotMatch(res.out, /baseHarness "harness" matches no file/);
  });

  test("an edit to a listed path invalidates the cached base, an unlisted one does not", () => {
    const { r, env } = setup("base-harness-key");
    const cacheFor = () => {
      writeFileSync(r.log, "");
      run(r, ["check", "--base", "base"], { env });
      return log(r).match(/-v (\S+\/cache\/visual-kit\/\S+):\/out/)?.[1];
    };
    const first = cacheFor();
    assert.ok(first, log(r));
    assert.equal(cacheFor(), first, "nothing changed: same key");
    writeFileSync(path.join(r.dir, "app/page.txt"), "edited app\n");
    assert.equal(cacheFor(), first, "the app is read from the merge base: its edits do not matter");
    writeFileSync(path.join(r.dir, "harness/seed.txt"), "edited harness\n");
    assert.notEqual(cacheFor(), first, "a listed path changed: a new base");
  });
});

describe("launcher cache key errors", { timeout: 60_000 }, () => {
  test("a listed file that cannot be read stops the run instead of counting as absent", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    const r = repo("cache-key-unreadable");
    writeFileSync(path.join(r.dir, "lock.txt"), "one\n", { mode: 0o000 });
    const res = run(r, ["check", "--base", "main"], { env: { XDG_CACHE_HOME: path.join(r.dir, "cache"), STUB_KEY_FILES: "lock.txt" } });
    assert.notEqual(res.status, 0);
    assert.match(res.out, /cannot hash lock\.txt/);
  });
});

describe("launcher host hooks", { timeout: 60_000 }, () => {
  const withHooks = (name, script) => {
    const r = repo(name);
    writeFileSync(path.join(r.dir, "visual/host-hooks.sh"), script);
    return r;
  };
  const answer = (r) => readFileSync(`${r.log}.res`, "utf8");
  const SCRIPT = `case "$1" in
  echo) shift 2; printf '%s|' "$@" ;;
  where) echo "$PWD $2" ;;
  fail) echo "boom"; exit 3 ;;
  big) head -c 70000 /dev/zero | tr '\\0' x; : >"$2/finished" ;;
  hang) echo $$ >"$2/hook.pid"; exec sleep 30 ;;
  huge) head -c 41943040 /dev/zero | tr '\\0' x; du -sk "$TMPDIR" >"$2/du"; : >"$2/finished" ;;
  linger) printf 'partial'; ( exec sleep 5 ) & ;;
  stubborn) trap '' TERM; echo $$ >"$2/hook.pid"; while :; do sleep 1; done ;;
esac
`;

  test("a request is answered by visual/host-hooks.sh: name, demo dir, arguments, stdout, exit code", () => {
    const r = withHooks("hook-ok", SCRIPT);
    run(r, ["landing", "--out", "out"], { env: { STUB_HOSTCALL: "echo\na b\n3\n" } });
    assert.equal(answer(r), "0\na b|3|");
    assert.match(dockerCalls(r), /-v \S+:\/hostcall .*-e VISUAL_KIT_HOSTCALL=\/hostcall/);
    run(r, ["landing", "--out", "out"], { env: { STUB_HOSTCALL: "where\n" } });
    assert.equal(answer(r), `0\n${r.dir} ${r.dir}\n`, "run from, and told, the demo's directory (the checkout for a landing run)");
    run(r, ["landing", "--out", "out"], { env: { STUB_HOSTCALL: "fail\n" } });
    assert.equal(answer(r), "3\nboom\n");
  });

  test("stdout is cut at 64 KiB without interrupting the script", () => {
    const r = withHooks("hook-big", SCRIPT);
    run(r, ["landing", "--out", "out"], { env: { STUB_HOSTCALL: "big\n" } });
    const [code, body] = [answer(r).slice(0, 2), answer(r).slice(2)];
    assert.equal(code, "0\n");
    assert.equal(body, "x".repeat(65536));
    assert.ok(existsSync(path.join(r.dir, "finished")), "the script ran to the end");
  });

  test("a hook still running when the launcher ends is stopped", () => {
    const r = withHooks("hook-hang", SCRIPT);
    run(r, ["landing", "--out", "out"], { env: { STUB_HOSTCALL: "hang\n", STUB_HOSTCALL_WAIT: "15", STUB_KEEP_REQUEST: "1" } });
    const pid = Number(readFileSync(path.join(r.dir, "hook.pid"), "utf8"));
    assert.ok(pid > 1);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the hook and its sleep are gone");
  });

  test("output past 64 KiB is never stored, and the hook still runs to the end", () => {
    const r = withHooks("hook-huge", SCRIPT);
    const tmpdirForRun = path.join(r.dir, "tmp");
    mkdirSync(tmpdirForRun);
    run(r, ["landing", "--out", "out"], { env: { STUB_HOSTCALL: "huge\n", TMPDIR: tmpdirForRun } });
    assert.equal(answer(r), `0\n${"x".repeat(65536)}`);
    assert.ok(existsSync(path.join(r.dir, "finished")), "the hook wrote all 40 MB and ran to the end");
    const usedKiB = Number(readFileSync(path.join(r.dir, "du"), "utf8").split(/\s/)[0]);
    assert.ok(usedKiB < 1024, `the temp dir held ${usedKiB} KiB right after the hook wrote 40 MB`);
  });

  // The runner withdraws req-<n> when hostTimeoutSec passes; the stub does the same, then keeps the capture alive.
  test("a request the runner gave up on is stopped while the capture is still running", () => {
    const r = withHooks("hook-abandoned", SCRIPT);
    const res = run(r, ["landing", "--out", "out"], { env: { STUB_HOSTCALL: "hang\n", STUB_HOSTCALL_WAIT: "10", STUB_LINGER: "4", STUB_PIDFILE: path.join(r.dir, "hook.pid") } });
    assert.equal(readFileSync(`${r.log}.alive`, "utf8").trim(), "gone", "stopped within the linger, not at the end of the capture");
    assert.match(res.out, /host hook 'hang' stopped: the capture gave up on it/);
    assert.equal(existsSync(`${r.log}.res`), false, "nobody reads an answer to an abandoned request");
  });

  test("output is kept when the hook leaves a process holding its stdout, and the next request is still served", () => {
    const r = withHooks("hook-linger", SCRIPT);
    run(r, ["landing", "--out", "out"], { env: { STUB_HOSTCALL: "linger\n", STUB_HOSTCALL2: "echo\nx\n" } });
    assert.equal(answer(r), "0\npartial");
    assert.equal(readFileSync(`${r.log}.res2`, "utf8"), "0\nx|");
  });

  test("an abandoned hook that ignores TERM is killed after the grace period", () => {
    const r = withHooks("hook-stubborn", SCRIPT);
    run(r, ["landing", "--out", "out"], { env: { STUB_HOSTCALL: "stubborn\n", STUB_HOSTCALL_WAIT: "10", STUB_LINGER: "6", STUB_PIDFILE: path.join(r.dir, "hook.pid") } });
    assert.equal(readFileSync(`${r.log}.alive`, "utf8").trim(), "gone");
  });

  test("a repo without the script gets no mount and no channel", () => {
    const r = repo("hook-none");
    run(r, ["landing", "--out", "out"]);
    assert.doesNotMatch(dockerCalls(r), /hostcall/);
  });

  test("the script's content is part of the base's cache key", () => {
    const r = withHooks("hook-key", SCRIPT);
    const env = { XDG_CACHE_HOME: path.join(r.dir, "cache") };
    const cacheFor = () => {
      writeFileSync(r.log, "");
      run(r, ["check", "--base", "main"], { env });
      return log(r).match(/-v (\S+\/cache\/visual-kit\/\S+):\/out/)?.[1];
    };
    const first = cacheFor();
    assert.ok(first, log(r));
    writeFileSync(path.join(r.dir, "visual/host-hooks.sh"), `${SCRIPT}# changed\n`);
    assert.notEqual(cacheFor(), first);
  });
});

describe("launcher baselines", { timeout: 60_000 }, () => {
  test("baseline regenerates the flagged scenes into visual/baselines, and refuses --routes", () => {
    const r = repo("baseline-mode");
    const narrowed = run(r, ["baseline", "--routes", "triage"]);
    assert.notEqual(narrowed.status, 0);
    assert.match(narrowed.out, /would drop the others/);
    run(r, ["baseline"]);
    const calls = dockerCalls(r);
    assert.match(calls, /-v \S+\/visual:\/out/, "the baselines folder is the output");
    assert.match(calls, /capture check .*--out \/out\/baselines .*--baseline-only/);
    assert.ok(existsSync(path.join(r.dir, "visual/baselines/.visual-kit")), "claimed like any output folder");
  });

  test("baseline will not write into a baselines folder it did not create", () => {
    const r = repo("baseline-claim");
    mkdirSync(path.join(r.dir, "visual/baselines"));
    writeFileSync(path.join(r.dir, "visual/baselines/precious.png"), "x");
    assert.match(run(r, ["baseline"]).out, /not written by visual-kit/);
  });

  test("HEALTH_GATE=1 adds --fail-on-health to the compare call, and only then", () => {
    const r = repo("health-gate");
    const compareCall = () => log(r).split("\n").find((l) => l.includes(" compare ")) ?? "";
    run(r, ["check", "--base", "main"], { env: { XDG_CACHE_HOME: path.join(r.dir, "cache") } });
    assert.doesNotMatch(compareCall(), /--fail-on-health/);
    writeFileSync(r.log, "");
    run(r, ["check", "--base", "main"], { env: { XDG_CACHE_HOME: path.join(r.dir, "cache"), HEALTH_GATE: "1" } });
    assert.match(compareCall(), /--fail-on-health/);
  });

  test("a check compares against visual/baselines only when it exists", () => {
    const r = repo("baseline-check");
    const compareCall = () => log(r).split("\n").find((l) => l.includes(" compare ")) ?? "";
    run(r, ["check", "--base", "main"], { env: { XDG_CACHE_HOME: path.join(r.dir, "cache") } });
    assert.doesNotMatch(compareCall(), /--baselines/);
    assert.match(compareCall(), /--config visual\/scenes\.json/, "the config carries the pixel tolerance");
    mkdirSync(path.join(r.dir, "visual/baselines"));
    writeFileSync(r.log, "");
    run(r, ["check", "--base", "main"], { env: { XDG_CACHE_HOME: path.join(r.dir, "cache") } });
    assert.match(compareCall(), /--baselines \/work\/visual\/baselines --config visual\/scenes\.json/);
  });
});

describe("launcher networking", { timeout: 60_000 }, () => {
  const dockerRun = (r) => log(r).split("\n").filter((l) => l.startsWith("run ")).join("\n");

  test("Linux uses host networking; bridge adds the host alias instead", () => {
    const host = repo("net-host");
    run(host, ["landing", "--out", "out"], { env: { VISUAL_KIT_HOST_NETWORK: "host" } });
    assert.match(dockerRun(host), /--network host/);
    const bridge = repo("net-bridge");
    run(bridge, ["landing", "--out", "out"], { env: { VISUAL_KIT_HOST_NETWORK: "bridge" } });
    assert.doesNotMatch(dockerRun(bridge), /--network host/);
    assert.match(dockerRun(bridge), /--add-host host\.docker\.internal:host-gateway/);
    assert.match(dockerRun(bridge), /VISUAL_KIT_HOST_ALIAS=host\.docker\.internal/);
  });

  test("bridge networking on Linux warns that the demo must listen beyond loopback", { skip: process.platform !== "linux" }, () => {
    const res = run(repo("net-warn"), ["landing", "--out", "out"], { env: { VISUAL_KIT_HOST_NETWORK: "bridge" } });
    assert.match(res.out, /bridge networking on Linux/);
  });

  test("an unknown network mode is refused", () => {
    const res = run(repo("net-bad"), ["landing", "--out", "out"], { env: { VISUAL_KIT_HOST_NETWORK: "overlay" } });
    assert.notEqual(res.status, 0);
    assert.match(res.out, /must be host or bridge/);
  });
});

describe("launcher: a merge base that does not start", { timeout: 60_000 }, () => {
  const png = path.join(tmp, "nobase.png");
  writeFileSync(png, PNG.sync.write(new PNG({ width: 2, height: 2 })));
  const git = (r, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: r.dir, encoding: "utf8" });
  const setup = (name) => {
    const r = repo(name);
    writeFileSync(path.join(r.dir, "visual/scenes.json"), JSON.stringify({ demo: { start: "true", url: "http://127.0.0.1:1" }, scenes: [{ name: "a", path: "/" }] }));
    writeFileSync(path.join(r.dir, ".gitignore"), "bin/\ndocker.log*\ncache/\nvisual/.out/\n");
    git(r, "add", "-A");
    git(r, "commit", "-qm", "scenes");
    return r;
  };
  // The stub's demo runs this first; the base's runs in the `<key>.wt` worktree, the working tree's in the repo.
  const check = (r, demo, extra = {}) =>
    run(r, ["check", "--base", "main"], {
      env: { XDG_CACHE_HOME: path.join(r.dir, "cache"), STUB_WRITE_PNG: "1", STUB_PNG: png, STUB_CLI: path.resolve("bin/visual-kit.mjs"), STUB_REAL_COMPARE: "1", STUB_DEMO_PREFIX: demo, ...extra },
    });
  const onBase = (cmd) => `case $PWD in *.wt) ${cmd};; esac; `;
  const BROKEN = onBase("echo BASE_IS_BROKEN; exit 1");
  const summary = (r) => JSON.parse(readFileSync(path.join(r.dir, "visual/.out/check/report/summary.json"), "utf8"));
  const cached = (r) => {
    const root = path.join(r.dir, "cache/visual-kit");
    const dir = path.join(root, readdirSync(root)[0]);
    return readdirSync(dir).filter((f) => existsSync(path.join(dir, f, "shots")) || f.endsWith(".wt"));
  };
  const noBaseLeft = (r) => {
    assert.equal(git(r, "worktree", "list").stdout.trim().split("\n").length, 1, "no base worktree");
    assert.deepEqual(cached(r), [], "no cached base");
  };

  for (const gate of ["0", "1"]) {
    test(`a base whose demo exits early: the working tree is rendered and reported (HEALTH_GATE=${gate})`, () => {
      const r = setup(`nobase-exit-${gate}`);
      const res = check(r, BROKEN, { HEALTH_GATE: gate });
      assert.equal(res.status, 0, res.out);
      assert.match(res.out, /BASE_IS_BROKEN/);
      assert.match(res.out, /the merge base does not start \(the demo exited before it was ready\)/);
      assert.equal(summary(r).base.available, false);
      assert.equal(summary(r).base.reason, "the demo exited before it was ready");
      assert.match(summary(r).base.log, /BASE_IS_BROKEN/);
      assert.equal(summary(r).new, 1);
      noBaseLeft(r);
    });
  }

  test("a base that never becomes ready is stopped, with its children, before the working tree's demo starts", () => {
    const r = setup("nobase-timeout");
    const pid = path.join(r.dir, "bin/base.pid");
    const seen = path.join(r.dir, "bin/seen");
    // The base never prints the ready line and has a child, as a server would.
    const demo = `case $PWD in *.wt) sleep 60 & echo $! >${pid}; wait;; *) if kill -0 $(cat ${pid}) 2>/dev/null; then echo alive; else echo gone; fi >${seen};; esac; `;
    const res = check(r, demo);
    assert.equal(res.status, 0, res.out);
    assert.match(summary(r).base.reason, /not ready after 5s/);
    assert.equal(readFileSync(seen, "utf8"), "gone\n");
    noBaseLeft(r);
  });

  test("neither side starts: the check fails", () => {
    const r = setup("nobase-both");
    const res = check(r, "echo broken; exit 1; ");
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /capturing the working tree[^]*visual-kit: the demo exited before it was ready/);
    noBaseLeft(r);
  });

  test("a base that starts and a working tree that does not: the check fails", () => {
    const r = setup("nobase-head");
    // A tree that differs from the merge base, so its own demo has to start.
    writeFileSync(path.join(r.dir, "app.txt"), "changed\n");
    const res = check(r, "case $PWD in *.wt) ;; *) exit 1;; esac; ");
    assert.notEqual(res.status, 0, res.out);
    assert.match(res.out, /the demo exited before it was ready/);
    assert.doesNotMatch(res.out, /the merge base does not start/);
  });

  test("CACHE_HEAD=1 still files the working tree's render, so later checks have a base again", () => {
    const r = setup("nobase-cache-head");
    // A commit on top of main, so the head's cache entry is not the merge base's.
    git(r, "checkout", "-qb", "repair");
    writeFileSync(path.join(r.dir, "app.txt"), "repaired\n");
    git(r, "add", "-A");
    git(r, "commit", "-qm", "repair");
    const res = check(r, BROKEN, { CACHE_HEAD: "1" });
    assert.equal(res.status, 0, res.out);
    const sha = git(r, "rev-parse", "HEAD").stdout.trim();
    assert.equal(readFileSync(path.join(r.dir, "visual/.out/check/cached-head"), "utf8").trim(), sha);
    const [entry, ...others] = cached(r);
    assert.deepEqual(others, [], "only the head is cached");
    const root = path.join(r.dir, "cache/visual-kit");
    assert.ok(existsSync(path.join(root, readdirSync(root)[0], entry, "complete")));
    // Once main is that commit, the entry is found under its key.
    git(r, "branch", "-f", "main", "HEAD");
    const next = check(r, BROKEN);
    assert.equal(next.status, 0, next.out);
    assert.match(next.out, /reusing the cached base/);
    assert.deepEqual(summary(r).base, { available: true });
  });

  test("the next check tries the base again", () => {
    const r = setup("nobase-retry");
    assert.equal(check(r, BROKEN).status, 0);
    const res = check(r, "");
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /capturing the base/);
    assert.deepEqual(summary(r).base, { available: true });
    assert.ok(!existsSync(path.join(r.dir, "visual/.out/check/base-log.txt")), "no stale log");
  });
});

describe("launcher: the base's dependencies", { timeout: 60_000 }, () => {
  const git = (r, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: r.dir, encoding: "utf8" });
  // Two commits on main, a listed lockfile, and an ignored dependency folder that only the working tree has.
  const setup = (name) => {
    const r = repo(name);
    writeFileSync(path.join(r.dir, ".gitignore"), "bin/\ndocker.log*\ncache/\nvisual/.out/\ndeps/\nseen.log\nran.log\n");
    writeFileSync(path.join(r.dir, "lock.txt"), "one\n");
    git(r, "add", "-A");
    git(r, "commit", "-qm", "lock");
    mkdirSync(path.join(r.dir, "deps"));
    writeFileSync(path.join(r.dir, "deps/marker.txt"), "working-tree\n");
    return r;
  };
  const seen = (r) => path.join(r.dir, "seen.log");
  const ran = (r) => path.join(r.dir, "ran.log");
  // Writes into the folder it runs in, as an installer would; through a link it would overwrite the working tree's.
  const install = (r) => `echo ran >>${ran(r)}; mkdir -p deps && echo own >deps/marker.txt`;
  const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  const marker = (r) => read(path.join(r.dir, "visual/.out/check/base-deps"));
  const reset = (r) => {
    writeFileSync(seen(r), "");
    writeFileSync(ran(r), "");
  };
  // `seen` gets one line per demo start: what the demo found in the dependency folder (the base's starts first).
  const check = (r, { command = "", base = "main", env = {} } = {}) => {
    reset(r);
    return run(r, ["check", "--base", base], {
      env: { XDG_CACHE_HOME: path.join(r.dir, "cache"), STUB_WRITE_PNG: "1", STUB_BASE_DEPS: "deps", STUB_KEY_FILES: "lock.txt extra.txt", STUB_DEMO_PREFIX: `cat deps/marker.txt >>${seen(r)}; `, STUB_BASE_DEPS_SETUP: command, ...env },
    });
  };
  const change = (r, content = "two\n") => writeFileSync(path.join(r.dir, "lock.txt"), content);
  const leftovers = (r) => readdirSync(path.join(r.dir, "cache/visual-kit"), { recursive: true }).filter((f) => /(shots|\.wt)$/.test(f));
  const oneWorktree = (r) => assert.equal(git(r, "worktree", "list").stdout.trim().split("\n").length, 1, "no base worktree");

  for (const withCommand of [false, true]) {
    test(`the merge base's CACHE_HEAD render is reused after a listed file changes (baseDepsSetup ${withCommand ? "set" : "not set"})`, () => {
      const r = setup(`deps-cache-head-${withCommand}`);
      const command = withCommand ? install(r) : "";
      assert.match(check(r, { command, base: "HEAD~1", env: { CACHE_HEAD: "1" } }).out, /cached this commit's render/);
      change(r);
      const res = check(r, { command });
      assert.equal(res.status, 0, res.out);
      assert.match(res.out, /reusing the cached base/);
      assert.doesNotMatch(res.out, /warning/);
      assert.equal(read(seen(r)), "working-tree\n", "only the head's demo starts");
      assert.equal(read(ran(r)), "");
      assert.equal(marker(r), "own\n");
    });
  }

  test("a changed file and a command: the base installs its own dependencies, and is reused", () => {
    const r = setup("deps-own");
    change(r);
    const res = check(r, { command: install(r) });
    assert.equal(res.status, 0, res.out);
    assert.equal(read(seen(r)), "own\nworking-tree\n", res.out);
    assert.equal(read(path.join(r.dir, "deps/marker.txt")), "working-tree\n", "the working tree's folder is untouched");
    assert.equal(marker(r), "own\n");
    oneWorktree(r);
    const next = check(r, { command: install(r) });
    assert.match(next.out, /reusing the cached base/, next.out);
    assert.equal(read(ran(r)), "");
    assert.equal(marker(r), "own\n");
  });

  test("a changed file and no command: a warning, the working tree's dependencies, never the own key", () => {
    const r = setup("deps-warn");
    change(r);
    const warning = /warning: lock\.txt changed .* both sides use the working tree's dependencies.*not shown/;
    const res = check(r);
    assert.equal(res.status, 0, res.out);
    assert.match(res.stderr, warning);
    assert.equal(read(seen(r)), "working-tree\nworking-tree\n");
    assert.equal(marker(r), "working-tree\n");
    const again = check(r);
    assert.match(again.out, /reusing the cached base/);
    assert.match(again.stderr, warning, "also for a cached base");
    assert.equal(marker(r), "working-tree\n");
    change(r, "one\n");
    const reverted = check(r);
    assert.match(reverted.out, /capturing the base/, reverted.out);
    assert.doesNotMatch(reverted.out, /warning/);
    assert.equal(marker(r), "own\n");
  });

  test("with a command, a base filed under the working-tree key is not used", () => {
    const r = setup("deps-wt-entry");
    change(r);
    assert.equal(check(r).status, 0);
    const res = check(r, { command: install(r) });
    assert.match(res.out, /capturing the base/, res.out);
    assert.equal(read(ran(r)), "ran\n");
    assert.equal(marker(r), "own\n");
  });

  test("no changed file: the command does not run and the folders are linked", () => {
    const r = setup("deps-unchanged");
    const res = check(r, { command: install(r) });
    assert.equal(res.status, 0, res.out);
    assert.equal(read(ran(r)), "");
    assert.equal(read(seen(r)).split("\n")[0], "working-tree");
    assert.doesNotMatch(res.out, /warning/);
    assert.equal(marker(r), "own\n");
  });

  test("a listed file that exists on one side only counts as changed", () => {
    const added = setup("deps-added");
    writeFileSync(path.join(added.dir, "extra.txt"), "new\n");
    assert.match(check(added).stderr, /warning: extra\.txt changed/);
    const removed = setup("deps-removed");
    unlinkSync(path.join(removed.dir, "lock.txt"));
    assert.match(check(removed).stderr, /warning: lock\.txt changed/);
  });

  test("a listed file that baseHarness covers is never a changed file", () => {
    const r = setup("deps-harness");
    change(r);
    const res = check(r, { command: install(r), env: { STUB_BASE_HARNESS: "lock.txt" } });
    assert.equal(res.status, 0, res.out);
    assert.equal(read(ran(r)), "");
  });

  test("a failing command stops the check and caches no base", () => {
    const r = setup("deps-fail");
    change(r);
    for (let i = 0; i < 2; i++) {
      const res = check(r, { command: "echo install-broke; exit 7" });
      assert.notEqual(res.status, 0, res.out);
      assert.match(res.out, /install-broke[^]*baseDepsSetup failed \(exit 7/);
      assert.doesNotMatch(res.out, /reusing the cached base/);
      assert.equal(read(seen(r)), "", "no demo starts");
      assert.equal(marker(r), "");
      assert.deepEqual(leftovers(r), []);
      oneWorktree(r);
    }
  });

  test("a check interrupted while the command runs stops it and removes the base worktree", () => {
    const r = setup("deps-interrupted");
    change(r);
    const res = check(r, { command: "kill -TERM $PPID; sleep 50" });
    assert.equal(res.status, 130, res.out);
    assert.deepEqual(leftovers(r), []);
    oneWorktree(r);
  });
});
