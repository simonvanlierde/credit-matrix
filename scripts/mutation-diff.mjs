// Runs Stryker on the files this branch changed since its merge base with origin/main, then lists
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
// Stryker requires a range to contain an entire expression. A line diff can omit part of an
// expression or have no added lines at all, so pass each surviving changed file in full.
const files = git("diff", "--name-only", "-z", "--no-renames", "--diff-filter=AM", base, "--", "src").split("\0");
const globs = config.mutate.filter((g) => !g.startsWith("!"));
const isTest = (file) => /\.(test|spec)\.tsx?$/.test(file) || file.includes("/__tests__/");

const mutate = files.filter((file) => !isTest(file) && globs.some((glob) => matchesGlob(file, glob)));
if (mutate.length === 0) {
  console.log(`No mutated source changed since ${base.slice(0, 9)}: nothing to run.`);
  process.exit(0);
}
console.log(`Mutating ${mutate.length} file(s) changed since ${base.slice(0, 9)}.`);

const run = (cmd, args) => spawnSync(cmd, args, { stdio: "inherit" }).status ?? 1;
const status = run("pnpm", ["exec", "stryker", "run", "--mutate", mutate.join(","), ...process.argv.slice(2)]);
if (status !== 0) process.exit(status);
process.exit(run("node", ["scripts/mutation-baseline.mjs", "--check"]));
