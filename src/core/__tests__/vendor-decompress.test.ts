// biome-ignore-all lint/correctness/noNodejsModules: hashes the vendored decoder's WebAssembly.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// SHA-256 of the WebAssembly inlined in woff2-encoder 2.0.0's dist/decompress.js, from the npm tarball.
const WASM_SHA256 = "863f026691f250f24d9c8b4b15284d60bdbee60f3e05010585557b2c5b6a7500";

it("vendors the woff2-encoder 2.0.0 WebAssembly unchanged", () => {
  const source = readFileSync(new URL("../vendor/decompress.js", import.meta.url), "utf8");
  const wasm = [...source.matchAll(/data:application\/octet-stream;base64,([A-Za-z0-9+/=]+)/g)];
  expect(wasm).toHaveLength(1);
  const bytes = Buffer.from(wasm[0]?.[1] ?? "", "base64");
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(WASM_SHA256);
  expect(source).toMatch(/^\/\/ Source: https:\/\/registry\.npmjs\.org\/woff2-encoder\/-\/woff2-encoder-2\.0\.0\.tgz/);
});
