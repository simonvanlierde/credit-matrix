// biome-ignore-all lint/correctness/noNodejsModules: a Node script that reads stdin and resolves the core's modules.
// Splits display names with CRediT Matrix's parser, for score.py: a JSON array of strings on stdin,
// a JSON array of [given, family] out, the family name with its particles as the shared test reads it.
//     node conformance/names/split.mjs < names.json
import { registerHooks } from "node:module";
import process from "node:process";
import { text } from "node:stream/consumers";

// The core imports its modules without an extension, as its bundler resolves them.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".")) throw error;
      return next(`${specifier}.ts`, context);
    }
  },
});
const { parseNameParts } = await import("../../src/core/parse-authors.ts");
const names = JSON.parse(await text(process.stdin));
const parts = names.map((name) => {
  const { firstName, middleName, surname } = parseNameParts(name);
  return [[firstName, middleName].filter(Boolean).join(" "), surname];
});
process.stdout.write(JSON.stringify(parts));
