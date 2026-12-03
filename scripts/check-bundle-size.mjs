// biome-ignore-all lint/correctness/noNodejsModules: Node build check.
// biome-ignore-all lint/suspicious/noConsole: build diagnostics.
// Run after `pnpm build`. Text assets are compressed individually, as a static host serves them.
// The precache, docs search and npm package are raw bytes.
//
// Ceilings: each limit below is a round number about 20% above the build. It is a backstop for many small
// steps adding up, not a measurement: never set one just above the build. When a ceiling trips, find what
// grew, then raise it in its own commit, back to about 20% headroom.
//
// Growth: given the sizes of main's build of the base commit in .bundle-sizes.base.json (CI downloads them), a change that grows
// any group by more than GROWTH_SHARE and GROWTH_MIN_BYTES fails, so a heavy dependency or a figure font in the
// precache shows up in the PR that adds it. BUNDLE_GROWTH_OK=1 (CI sets it for the `bundle-growth` label)
// accepts the growth on purpose. Every run writes its sizes to .bundle-sizes.json.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { gzipSync } from "node:zlib";

// The app shell every visit loads.
const LIMIT_GZIP = 560_000;
// Docs navigation, tool links, section outlines and live examples; Markdown stays prerendered.
const DOCS_LIMIT_GZIP = 8_000;
// Component UI and the English index, loaded on the first docs visit, outside the install precache.
const SEARCH_LIMIT = 580_000;
// Embedded-font PDF generation and WOFF2 decoding, loaded on export.
const FIGURE_LIMIT_GZIP = 800_000;
// Pages, scripts, styles, UI fonts, Noto Sans and the subsetter. Any other figure font is 0.62-14.9 MB, and the
// growth check catches one added here.
const PRECACHE_LIMIT = 5_300_000;
// The statement reader's worker (the onnxruntime-web glue and a BPE tokenizer), loaded only when someone asks
// for the model, never at install; transformers.js would be 142.9 kB.
const READER_LIMIT_GZIP = 35_000;
// WebMCP tool registration, loaded only when the browser has a model context.
const WEBMCP_LIMIT_GZIP = 5_000;
// The w8 model it downloads from the Hugging Face Hub, as census/model.json records it (the worker refuses a
// file of another size or hash): 75.2 MB; int8 is 70.0 MB, fp32 275 MB. A cap on a download, not a ceiling.
const MODEL_LIMIT = 80_000_000;
// Every `npm i credit-matrix` downloads it; the fonts live in credit-matrix-fonts.
const PACKAGE_LIMIT = 5_000_000;
// Gzipped HTML, scripts and CSS, plus raw WOFF2 preloads, for each first visit.
const PAGE_WEIGHT_LIMITS = [
  ["index.html", 510_000],
  ["census.html", 440_000],
];
// A change may grow a group by up to 5% or 2 kB, whichever is larger, without the bundle-growth label.
const GROWTH_SHARE = 0.05;
const GROWTH_MIN_BYTES = 2_000;
/** Sizes by group, in bytes, for the growth check. */
const measured = {};

const dir = join(import.meta.dirname, "..", "out", "assets");
const files = existsSync(dir)
  ? readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".js"))
      .map((f) => ({ name: f, bytes: readFileSync(join(dir, f)) }))
  : [];
if (files.length === 0) {
  console.error(`check-bundle-size: no .js files in ${dir}. Run 'pnpm build' first.`);
  process.exit(1);
}
const kb = (n) => `${(n / 1000).toFixed(1)} kB`;
const pageAssets = /\/(?:assets|fonts)\/[^"'\s)\\]+\.(?:js|css|woff2)(?=["'\s)\\])/g;
for (const [page, limit] of PAGE_WEIGHT_LIMITS) {
  const html = readFileSync(join(dir, "..", page), "utf8");
  // The prerenderer also queues scripts and preloads in an inline loader with escaped slashes.
  const paths = new Set(html.replaceAll("\\u002f", "/").match(pageAssets) ?? []);
  const weight = [...paths].reduce(
    (sum, path) => {
      const bytes = readFileSync(join(dir, "..", path));
      return sum + (path.endsWith(".woff2") ? bytes.length : gzipSync(bytes, { level: 9 }).length);
    },
    gzipSync(html, { level: 9 }).length,
  );
  console.log(`check-bundle-size: page weight ${page}: ${kb(weight)} (limit ${kb(limit)})`);
  if (weight > limit) {
    console.error(`check-bundle-size: ${page} is over its page weight budget.`);
    process.exit(1);
  }
}
// The font family search, the font provider it shares with the figure exporter, and bidi-js are chunks
// that load only with the figure exporter.
const figure = ({ name }) => /^(?:figures|font-search|figure-fonts|bidi|decompress)-/.test(name);
// The docs chunks by source, from the manifest: their file names (README-*, heatmap-*) say too little.
const manifest = JSON.parse(readFileSync(join(dir, "..", ".vite", "manifest.json"), "utf8"));
const docsFiles = new Set(
  Object.entries(manifest)
    .filter(([source]) => /\.md\?raw$|^src\/app\/docs\/|^src\/docs\/LiveExample\.tsx$/.test(source))
    .map(([, { file }]) => file.replace(/^assets\//, "")),
);
const docs = ({ name }) => docsFiles.has(name);
const reader = ({ name }) => name.startsWith("statement-reader.worker-");
const webmcp = ({ name }) => name.startsWith("webmcp-");
for (const [label, limit, group] of [
  ["app", LIMIT_GZIP, files.filter((file) => !(figure(file) || docs(file) || reader(file) || webmcp(file)))],
  ["figure exporter", FIGURE_LIMIT_GZIP, files.filter(figure)],
  ["docs", DOCS_LIMIT_GZIP, files.filter(docs)],
  ["statement reader", READER_LIMIT_GZIP, files.filter(reader)],
  ["webmcp", WEBMCP_LIMIT_GZIP, files.filter(webmcp)],
]) {
  const gzip = group.reduce((n, { bytes }) => n + gzipSync(bytes, { level: 9 }).length, 0);
  measured[label] = gzip;
  console.log(`check-bundle-size: ${label}: ${kb(gzip)} gzip (limit ${kb(limit)})`);
  if (group.length === 0 || gzip > limit) {
    console.error(`check-bundle-size: ${label} is missing or over its gzip budget.`);
    process.exit(1);
  }
}

// MODEL_FILE in src/lib/statement-reader.ts is the one .onnx file model.json pins by size.
const pinnedBytes = JSON.parse(readFileSync(join(import.meta.dirname, "..", "census", "model.json"), "utf8")).bytes;
const MODEL_FILE = Object.keys(pinnedBytes ?? {}).find((file) => file.endsWith(".onnx")) ?? "an .onnx file";
const modelBytes = pinnedBytes?.[MODEL_FILE];
console.log(`check-bundle-size: statement reader model: ${kb(modelBytes ?? 0)} (limit ${kb(MODEL_LIMIT)})`);
if (!(modelBytes > 0) || modelBytes > MODEL_LIMIT) {
  console.error(`check-bundle-size: census/model.json records no ${MODEL_FILE} size, or one over its budget.`);
  process.exit(1);
}

const sw = existsSync(join(dir, "..", "sw.js")) ? readFileSync(join(dir, "..", "sw.js"), "utf8") : "";
const precached = JSON.parse(sw.match(/const ASSETS = (\[.*?\]);/)?.[1] ?? "null");
if (!precached) {
  console.error("check-bundle-size: no stamped ASSETS list in out/sw.js. Run 'pnpm build' first.");
  process.exit(1);
}
const precachedPages = JSON.parse(sw.match(/const PRECACHED_PAGES = (\[.*?\]);/)?.[1] ?? "null");
if (!precachedPages) throw new Error("check-bundle-size: no stamped PRECACHED_PAGES list in out/sw.js");
const installFiles = new Set(precached);
let pageBytes = 0;
for (const path of precachedPages) {
  const file = path === "/" ? "/index.html" : `${path}.html`;
  installFiles.add(file);
  const html = readFileSync(join(dir, "..", file), "utf8");
  pageBytes += Buffer.byteLength(html);
  for (const asset of html.match(pageAssets) ?? []) installFiles.add(asset);
}
const sizes = [...installFiles].map((path) => ({ path, bytes: readFileSync(join(dir, "..", path)).length }));
const searchAssets = JSON.parse(sw.match(/const SEARCH_ASSETS = (\[.*?\]);/)?.[1] ?? "null");
if (!searchAssets?.length) throw new Error("check-bundle-size: no stamped SEARCH_ASSETS list in out/sw.js");
const searchBytes = searchAssets.reduce(
  (sum, path) => sum + readFileSync(join(dir, "..", path.split("?")[0])).length,
  0,
);
console.log(`check-bundle-size: docs search: ${kb(searchBytes)} raw (limit ${kb(SEARCH_LIMIT)})`);
if (searchBytes > SEARCH_LIMIT) throw new Error("check-bundle-size: docs search is over its budget");
measured["docs search"] = searchBytes;
const total = sizes.reduce((n, { bytes }) => n + bytes, 0);
measured["install precache"] = total;
const fonts = sizes.filter(({ path }) => /\.(?:ttf|otf|woff2?)$/.test(path));
const fontBytes = fonts.reduce((n, { bytes }) => n + bytes, 0);
console.log(`check-bundle-size: install precache pages: ${precachedPages.length}, ${kb(pageBytes)} raw`);
console.log(
  `check-bundle-size: install precache: ${kb(total)} raw, fonts ${kb(fontBytes)} (limit ${kb(PRECACHE_LIMIT)})`,
);
if (total > PRECACHE_LIMIT) {
  const named = fonts.length ? `; fonts: ${fonts.map(({ path }) => path).join(", ")}` : "";
  console.error(`check-bundle-size: the service worker precache is over its budget${named}.`);
  process.exit(1);
}

const core = join(import.meta.dirname, "..", "src", "core");
// Scripts off: `pnpm build` already wrote dist/, and prepack would build it again.
const packed = JSON.parse(
  execFileSync("pnpm", ["pack", "--dry-run", "--json", "--config.ignore-scripts=true"], {
    cwd: core,
    encoding: "utf8",
  }),
);
const fontFiles = packed.files.filter(({ path }) => path.endsWith(".ttf"));
if (fontFiles.length) {
  console.error(
    `check-bundle-size: fonts belong in credit-matrix-fonts, not the npm package: ${fontFiles.map(({ path }) => path).join(", ")}.`,
  );
  process.exit(1);
}
const unpacked = packed.files.reduce((n, { path }) => n + statSync(join(core, path)).size, 0);
measured["npm package"] = unpacked;
console.log(`check-bundle-size: npm package: ${kb(unpacked)} unpacked (limit ${kb(PACKAGE_LIMIT)})`);
if (unpacked > PACKAGE_LIMIT) {
  const largest = packed.files
    .map(({ path }) => ({ path, bytes: statSync(join(core, path)).size }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 3)
    .map(({ path, bytes }) => `${path} ${kb(bytes)}`);
  console.error(`check-bundle-size: the npm package is over its budget; largest files: ${largest.join(", ")}.`);
  process.exit(1);
}

const root = join(import.meta.dirname, "..");
writeFileSync(join(root, ".bundle-sizes.json"), `${JSON.stringify(measured, null, 2)}\n`);
const basePath = join(root, ".bundle-sizes.base.json");
if (!existsSync(basePath)) {
  console.log("check-bundle-size: no .bundle-sizes.base.json, so no growth check.");
  process.exit(0);
}
const base = JSON.parse(readFileSync(basePath, "utf8")) ?? {};
const rows = Object.entries(measured).map(([label, bytes]) => {
  // A group the base build lacks counts in full, so a new group over GROWTH_MIN_BYTES needs the label too.
  const before = base[label] ?? 0;
  const grown = bytes - before;
  const over = grown > Math.max(before * GROWTH_SHARE, GROWTH_MIN_BYTES);
  const change = label in base ? `${grown >= 0 ? "+" : ""}${kb(grown)}` : "new";
  return { label, bytes, change, over };
});
const table = [
  "| Group | Size | Change vs main |",
  "| --- | ---: | ---: |",
  ...rows.map(({ label, bytes, change, over }) => `| ${label} | ${kb(bytes)} | ${change}${over ? " ⚠" : ""} |`),
].join("\n");
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Bundle size\n\n${table}\n`);
const grownTooMuch = rows.filter(({ over }) => over).map(({ label }) => label);
if (grownTooMuch.length && process.env.BUNDLE_GROWTH_OK !== "1") {
  console.error(
    `check-bundle-size: ${grownTooMuch.join(", ")} grew by more than ${GROWTH_SHARE * 100}% and ${kb(GROWTH_MIN_BYTES)} against main. Find what grew; if it is meant to, add the bundle-growth label and re-run.`,
  );
  process.exit(1);
}
