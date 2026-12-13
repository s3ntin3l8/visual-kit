// Cuts a full check render down to the scenes `--routes` selects, so a narrowed check can compare against a base that
// rendered everything. Scene selection lives here and not in the launcher: a route is a scene name or a path prefix.
import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { guardReplace } from "./output.mjs";
import { selectScenes, variants } from "./profiles.mjs";

/**
 * Deletes the shots (and their text snapshots) of unselected scenes from the check render in `dir`. metrics.json and
 * elements.json keep their entries: `compare` only looks them up for a shot that is there.
 * Returns the names of the scenes kept. Throws when the routes select nothing a check renders: with an empty head
 * (the merge base checking itself) that would otherwise compare as clean.
 */
export function narrow({ cfg, dir, routes }) {
  const names = selectScenes(cfg, "check", routes).filter((s) => variants(cfg, "check", s).length).map((s) => s.name);
  if (!names.length) throw new Error(`no scene matches profile "check" and --routes ${routes.join(",")}`);
  guardReplace(dir); // it deletes: only from a folder this tool wrote
  const keep = new Set(names);
  for (const file of readdirSync(dir)) {
    // `<scene>.<viewport>.<scheme>.png` / `.aria.txt`; a scene name has no dot (schema).
    if ((file.endsWith(".png") || file.endsWith(".aria.txt")) && !keep.has(file.split(".")[0])) rmSync(path.join(dir, file));
  }
  return names;
}
