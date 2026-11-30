// Runs Stryker on the lines this branch changed since its merge base with origin/main, then lists
// the survivors that test/mutation-baseline.txt does not have. It is the quick check for a pull
// request: the full `pnpm mutation` run stays the gate, because this one never sees survivors in
// code the branch left alone. Extra arguments go to `stryker run`; MUTATION_BASE overrides the base.
// biome-ignore-all lint/correctness/noNodejsModules: Node script, not client code.
// biome-ignore-all lint/suspicious/noConsole: console is the script's summary output.

import { spawnSync } from "node:child_process";
import { matchesGlob } from "node:path";
import process from "node:process";
import config from "../stryker.config.mjs";

const git = (...args) => {
  const run = spawnSync("git", args, { encoding: "utf8", maxBuffer: 268_435_456 });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout;
};

const base = git("merge-base", "HEAD", process.env.MUTATION_BASE ?? "origin/main").trim();
// -U0 gives one hunk per changed run; the working tree is included, so uncommitted edits count.
const diff = git("diff", "-U0", "--no-renames", "--diff-filter=AM", base, "--", "src");
const globs = config.mutate.filter((g) => !g.startsWith("!"));
const isTest = (file) => /\.(test|spec)\.tsx?$/.test(file) || file.includes("/__tests__/");

const ranges = new Map();
let current = null;
for (const row of diff.split("\n")) {
  if (row.startsWith("+++ ")) {
    const name = row.slice(6);
    current = !isTest(name) && globs.some((g) => matchesGlob(name, g)) ? name : null;
  }
  const hunk = current && /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(row);
  if (!hunk) continue;
  const start = Number(hunk[1]);
  const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
  if (count > 0) ranges.set(current, [...(ranges.get(current) ?? []), `${start}-${start + count - 1}`]);
}

if (ranges.size === 0) {
  console.log(`No mutated source changed since ${base.slice(0, 9)}: nothing to run.`);
  process.exit(0);
}
const mutate = [...ranges].flatMap(([name, spans]) => spans.map((span) => `${name}:${span}`));
console.log(`Mutating ${mutate.length} range(s) in ${ranges.size} file(s) changed since ${base.slice(0, 9)}.`);

const run = (cmd, args) => spawnSync(cmd, args, { stdio: "inherit" }).status ?? 1;
const status = run("pnpm", ["exec", "stryker", "run", "--mutate", mutate.join(","), ...process.argv.slice(2)]);
if (status !== 0) process.exit(status);
process.exit(run("node", ["scripts/mutation-baseline.mjs", "--check"]));
