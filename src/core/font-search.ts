// biome-ignore-all lint/suspicious/noBitwiseOperators: font tables pack flags into bit fields.

import { FigureFontFileError, nodeModule } from "./figure-fonts";
import { decodeWebFont } from "./web-font";

// Finds a font family by name for figures, in Node: the `fontPath` folders first, then the system font
// folders. Only figures.ts loads this module, and only for a family other than sans or serif.

export interface FoundFont {
  /** The family's own name, from the font file. */
  family: string;
  file: string;
  /** A standalone face: one face of a collection is copied out into its own file. */
  bytes: Uint8Array;
  /** OS/2 fsType bit 0x0100: the face must be embedded whole. */
  noSubset: boolean;
  /** The face's own classification says serif: its fallback faces should be serif too. */
  serif: boolean;
  /** Set when the face's embedding permission restricts documents that embed it. */
  warning?: string;
  /** The OS/2 fsType embedding restriction behind `warning`, for callers that word it themselves. */
  restriction?: EmbeddingRestriction;
  /** The variation axis tags, empty for a static face. */
  axes: string[];
}

export type EmbeddingRestriction = "bitmap" | "preview-print" | "restricted";

export interface FontSearchOptions {
  fontPath?: string[];
  ignoreSystemFonts?: boolean;
}

interface Face {
  file: string;
  /** Face offset in a collection; 0 for a single font. */
  offset: number;
  families: string[];
  /** usWeightClass, or for a variable face the weight in its wght range nearest 400. */
  weight: number;
  width: number;
  upright: boolean;
  variable: boolean;
}

const WEB_FONT_FILE = /\.woff2?$/i;
// Web fonts are found only to name them in the error when a family exists only as one.
const FONT_FILE = /\.(?:ttf|otf|ttc|otc|woff2?)$/i;
const SFNT = new Set(["\x00\x01\x00\x00", "OTTO", "true"]);

const text = (bytes: Uint8Array) => String.fromCharCode(...bytes);

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Name ID 16 (typographic family) where the face has one, else name ID 1, in every language it lists:
 * Windows US English first, then other Windows and Unicode records, then Mac Roman, whatever the table order.
 * A face whose ID 16 is only localized leads with its US English ID 1, so the embedded name stays English.
 */
function familyNames(name: Uint8Array): string[] {
  const data = view(name);
  const count = data.getUint16(2);
  const strings = data.getUint16(4);
  const names = new Map<number, { order: number; value: string }[]>();
  for (let index = 0; index < count; index++) {
    const record = 6 + index * 12;
    if (record + 12 > name.length) break;
    const [platform, encoding, language, id] = [0, 2, 4, 6].map((at) => data.getUint16(record + at));
    if (id !== 1 && id !== 16) continue;
    const start = strings + data.getUint16(record + 10);
    const raw = name.subarray(start, start + data.getUint16(record + 8));
    let value: string;
    let order: number;
    if (platform === 3) [value, order] = [new TextDecoder("utf-16be").decode(raw), language === 0x409 ? 0 : 1];
    else if (platform === 0) [value, order] = [new TextDecoder("utf-16be").decode(raw), 2];
    else if (platform === 1 && encoding === 0) [value, order] = [new TextDecoder("macintosh").decode(raw), 3];
    else continue;
    names.set(id, [...(names.get(id) ?? []), { order, value }]);
  }
  const family = (names.get(16) ?? names.get(1) ?? []).sort((a, b) => a.order - b.order);
  const english = names.get(1)?.find(({ order }) => order === 0);
  if (english && family[0]?.order !== 0) family.unshift(english);
  return family.map(({ value }) => value);
}

/** The fvar axes by tag, as [minimum, maximum]; throws when the table's axis records leave it. */
function variationAxes(fvar: Uint8Array, file: string): Map<string, [number, number]> {
  const data = view(fvar);
  const axes = new Map<string, [number, number]>();
  if (fvar.length < 16) throw new FigureFontFileError(`${file} has a truncated fvar table.`);
  const [first, count, size] = [data.getUint16(4), data.getUint16(8), data.getUint16(10)];
  if (size < 20 || first + count * size > fvar.length)
    throw new FigureFontFileError(`${file} has a truncated fvar table.`);
  for (let index = 0; index < count; index++) {
    const axis = first + index * size;
    axes.set(text(fvar.subarray(axis, axis + 4)), [data.getInt32(axis + 4) / 65536, data.getInt32(axis + 12) / 65536]);
  }
  return axes;
}

/** The tables a face's directory lists, by tag, as absolute file offsets and lengths. */
function directory(header: Uint8Array): Map<string, { offset: number; length: number }> {
  const data = view(header);
  const tables = new Map<string, { offset: number; length: number }>();
  for (let index = 0; index < data.getUint16(4); index++) {
    const record = 12 + index * 16;
    if (record + 16 > header.length) break;
    tables.set(text(header.subarray(record, record + 4)), {
      offset: data.getUint32(record + 8),
      length: data.getUint32(record + 12),
    });
  }
  return tables;
}

function faceInfo(file: string, offset: number, tables: Map<string, Uint8Array>): Face | undefined {
  const name = tables.get("name");
  const os2 = tables.get("OS/2");
  const fvar = tables.get("fvar");
  if (!name || !os2 || os2.length < 64) return undefined;
  const data = view(os2);
  const weights = fvar ? variationAxes(fvar, file).get("wght") : undefined;
  return {
    file,
    offset,
    families: familyNames(name).map((family) => family.normalize("NFC")),
    weight: weights ? Math.min(Math.max(400, weights[0]), weights[1]) : data.getUint16(4),
    width: data.getUint16(6),
    // fsSelection bit 0 is italic, bit 9 oblique.
    upright: (data.getUint16(62) & 0x201) === 0,
    variable: tables.has("fvar"),
  };
}

type Handle = Awaited<ReturnType<typeof import("node:fs/promises").open>>;

async function readAt(handle: Handle, position: number, length: number): Promise<Uint8Array> {
  const buffer = new Uint8Array(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

/** Each face in a TrueType or OpenType file or collection, from its table directory, name and OS/2 only. */
async function faces(file: string): Promise<Face[]> {
  const { open } = await nodeModule<typeof import("node:fs/promises")>("node:fs/promises");
  const handle = await open(file).catch(() => undefined);
  if (!handle) return [];
  try {
    const head = await readAt(handle, 0, 12);
    if (head.length < 12) return [];
    // A collection lists each face's offset after its 12-byte header.
    const collection = text(head.subarray(0, 4)) === "ttcf";
    const count = collection ? view(head).getUint32(8) : 0;
    const { size } = await handle.stat();
    // A forged count would size the face-list buffer: up to 16 GiB.
    if (collection && (count > 1024 || 12 + count * 4 > size)) return [];
    const list = collection ? view(await readAt(handle, 12, count * 4)) : undefined;
    const starts = list ? Array.from({ length: list.byteLength / 4 }, (_, index) => list.getUint32(index * 4)) : [0];
    const found: Face[] = [];
    for (const start of starts) {
      const face = await readAt(handle, start, 12);
      if (face.length < 12 || !SFNT.has(text(face.subarray(0, 4)))) continue;
      const records = directory(await readAt(handle, start, 12 + view(face).getUint16(4) * 16));
      const tables = new Map<string, Uint8Array>();
      for (const tag of ["name", "OS/2", "fvar"]) {
        const record = records.get(tag);
        // A forged table length would size the read buffer: up to 4 GiB.
        if (record && record.offset + record.length > size) continue;
        if (record) tables.set(tag, await readAt(handle, record.offset, record.length));
      }
      const described = faceInfo(file, start, tables);
      if (described) found.push(described);
    }
    return found;
  } catch {
    // A damaged file in a font folder is skipped, as fontconfig skips it.
    return [];
  } finally {
    await handle.close();
  }
}

// WOFF2's known-table index: name is entry 5.
const WOFF2_NAME = 5;
// A name table is a few kB; the cap stops a decompression bomb from filling memory.
const MAX_DECOMPRESSED = 64 << 20;

function base128(data: DataView, at: { offset: number }): number {
  let value = 0;
  for (let index = 0; index < 5; index++) {
    const byte = data.getUint8(at.offset++);
    value = value * 128 + (byte & 0x7f);
    if (!(byte & 0x80)) return value;
  }
  return value;
}

/** A WOFF or WOFF2 file's family names, so a search can say the family is installed only as a web font. */
async function webFontFamilies(file: string): Promise<string[]> {
  const { readFile } = await nodeModule<typeof import("node:fs/promises")>("node:fs/promises");
  const { brotliDecompressSync, inflateSync } = await nodeModule<typeof import("node:zlib")>("node:zlib");
  try {
    const bytes = new Uint8Array(await readFile(file));
    const data = view(bytes);
    const signature = text(bytes.subarray(0, 4));
    if (signature === "wOFF") {
      for (let index = 0; index < data.getUint16(12); index++) {
        const record = 44 + index * 20;
        if (text(bytes.subarray(record, record + 4)) !== "name") continue;
        const offset = data.getUint32(record + 4);
        const table = bytes.subarray(offset, offset + data.getUint32(record + 8));
        return familyNames(
          table.length < data.getUint32(record + 12)
            ? new Uint8Array(inflateSync(table, { maxOutputLength: MAX_DECOMPRESSED }))
            : table,
        );
      }
    }
    if (signature === "wOF2") {
      // Tables follow each other unpadded in one Brotli stream, in directory order, after the directory.
      const at = { offset: 48 };
      let start = 0;
      let name: { start: number; length: number } | undefined;
      for (let index = 0; index < data.getUint16(12); index++) {
        const flags = data.getUint8(at.offset++);
        const known = flags & 0x3f;
        if (known === 63) at.offset += 4;
        const length = base128(data, at);
        // glyf and loca are transformed at version 0, every other table at any other version.
        const transformed = known === 10 || known === 11 ? flags >> 6 === 0 : flags >> 6 !== 0;
        const stored = transformed ? base128(data, at) : length;
        if (known === WOFF2_NAME) name = { start, length };
        start += stored;
      }
      if (name && text(bytes.subarray(4, 8)) !== "ttcf") {
        const stream = brotliDecompressSync(bytes.subarray(at.offset, at.offset + data.getUint32(20)), {
          maxOutputLength: MAX_DECOMPRESSED,
        });
        return familyNames(new Uint8Array(stream).subarray(name.start, name.start + name.length));
      }
    }
  } catch {
    // An unreadable web font only loses the hint.
  }
  return [];
}

async function fontFiles(folder: string, pattern: RegExp): Promise<string[]> {
  const { readdir, realpath, stat } = await nodeModule<typeof import("node:fs/promises")>("node:fs/promises");
  const { join } = await nodeModule<typeof import("node:path")>("node:path");
  const files: string[] = [];
  // Folder by folder, so one unreadable subfolder hides only itself; real paths stop symlink loops.
  const seen = new Set<string>();
  const pending = [folder];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const real = await realpath(next).catch(() => undefined);
    if (!real || seen.has(real)) continue;
    seen.add(real);
    const entries = await readdir(next, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(next, entry.name);
      const isFolder =
        entry.isDirectory() || (entry.isSymbolicLink() && (await stat(path).catch(() => undefined))?.isDirectory());
      if (isFolder) pending.push(path);
      else if (pattern.test(entry.name)) files.push(path);
    }
  }
  return files.sort();
}

/** The folders fontconfig, macOS and Windows install fonts in, for this platform. */
async function systemFolders(): Promise<string[]> {
  const process = (globalThis as { process?: NodeJS.Process }).process;
  const { homedir } = await nodeModule<typeof import("node:os")>("node:os");
  const { join } = await nodeModule<typeof import("node:path")>("node:path");
  const env = process?.env ?? {};
  const home = homedir();
  if (process?.platform === "win32")
    return [
      join(env.WINDIR ?? "C:\\Windows", "Fonts"),
      join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Microsoft", "Windows", "Fonts"),
    ];
  if (process?.platform === "darwin")
    return ["/System/Library/Fonts", "/Library/Fonts", join(home, "Library", "Fonts")];
  const data = [
    env.XDG_DATA_HOME || join(home, ".local", "share"),
    ...(env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":"),
  ];
  return [
    ...new Set([
      ...data.filter(Boolean).map((folder) => join(folder, "fonts")),
      "/usr/share/fonts",
      "/usr/local/share/fonts",
      join(home, ".local", "share", "fonts"),
      join(home, ".fonts"),
    ]),
  ];
}

/**
 * CSS Fonts 4 matching for weight 400: 400, then 401-500 ascending, then lighter weights descending, then
 * weights above 500 ascending. Then the width nearest normal, and a static face before a variable one.
 */
function rank(face: Face): number[] {
  const { weight: w } = face;
  const weight = w >= 400 && w <= 500 ? w - 400 : w < 400 ? 500 - w : 2000 + w;
  return [face.upright ? 0 : 1, weight, Math.abs(face.width - 5), face.variable ? 1 : 0];
}

function compare(a: Face, b: Face): number {
  const [left, right] = [rank(a), rank(b)];
  for (const [index, value] of left.entries()) if (value !== right[index]) return value - (right[index] ?? 0);
  return 0;
}

function checksum(bytes: Uint8Array): number {
  const data = view(bytes);
  let sum = 0;
  for (let offset = 0; offset + 4 <= bytes.length; offset += 4) sum = (sum + data.getUint32(offset)) % 2 ** 32;
  return sum;
}

/** One face of a collection as a standalone font file. Collection table offsets are absolute in the file. */
function standalone(file: Uint8Array, offset: number): Uint8Array {
  const tables = [...directory(file.subarray(offset))].sort(([a], [b]) => (a < b ? -1 : 1));
  const header = 12 + tables.length * 16;
  const padded = tables.reduce((sum, [, { length }]) => sum + Math.ceil(length / 4) * 4, 0);
  const bytes = new Uint8Array(header + padded);
  const data = view(bytes);
  bytes.set(file.subarray(offset, offset + 12));
  let at = header;
  let head = -1;
  for (const [index, [tag, { offset: from, length }]] of tables.entries()) {
    const record = 12 + index * 16;
    bytes.set(file.subarray(from, from + length), at);
    for (let char = 0; char < 4; char++) bytes[record + char] = tag.charCodeAt(char);
    if (tag === "head") {
      head = at;
      data.setUint32(at + 8, 0);
    }
    data.setUint32(record + 4, checksum(bytes.subarray(at, at + Math.ceil(length / 4) * 4)));
    data.setUint32(record + 8, at);
    data.setUint32(record + 12, length);
    at += Math.ceil(length / 4) * 4;
  }
  if (head >= 0) data.setUint32(head + 8, (0xb1b0afba - checksum(bytes) + 2 ** 32) % 2 ** 32);
  return bytes;
}

/**
 * Whether the face classes itself as serif: the OS/2 sFamilyClass class (1-5 and 7 serif, 8 sans), else
 * PANOSE Latin Text (family type 2) with a serif style of 2-10 (11-13 are sans). Unclassified faces are sans.
 */
function isSerif(os2: DataView): boolean {
  const family = os2.getUint8(30);
  if ((family >= 1 && family <= 5) || family === 7) return true;
  if (family === 8) return false;
  const style = os2.getUint8(33);
  return os2.getUint8(32) === 2 && style >= 2 && style <= 10;
}

/** Why the face's OS/2 fsType restricts embedding it, if it does. */
function restriction(fsType: number): EmbeddingRestriction | undefined {
  const usage = fsType & 0xf;
  // OS/2 versions 0-2 can set several usage bits; the least restrictive one applies.
  if (fsType & 0x200) return "bitmap";
  if (usage & 8 || !usage) return undefined;
  if (usage & 4) return "preview-print";
  if (usage & 2) return "restricted";
  return undefined;
}

const RESTRICTION_TEXT: Record<EmbeddingRestriction, string> = {
  bitmap: "bitmap embedding only",
  "preview-print": "preview and print embedding",
  restricted: "restricted license embedding",
};

/** Find `family` (case-insensitive) and read its upright regular face. */
export async function findFigureFont(family: string, options: FontSearchOptions = {}): Promise<FoundFont> {
  if (!(globalThis as { process?: NodeJS.Process }).process?.versions?.node)
    throw new FigureFontFileError(`A figure font family (${family}) can only be used in Node; use sans or serif.`);
  const wanted = family.trim().normalize("NFC").toLowerCase();
  if (!wanted) throw new FigureFontFileError("The figure font family name is empty.");
  const { resolve } = await nodeModule<typeof import("node:path")>("node:path");
  const groups = (options.fontPath ?? []).map((folder) => [resolve(folder)]);
  if (!options.ignoreSystemFonts) groups.push(await systemFolders());
  let best: Face | undefined;
  const { readFile } = await nodeModule<typeof import("node:fs/promises")>("node:fs/promises");
  for (const folders of groups) {
    for (const folder of folders)
      for (const file of await fontFiles(folder, FONT_FILE)) {
        let candidates: Face[];
        if (WEB_FONT_FILE.test(file)) {
          if (!(await webFontFamilies(file)).some((name) => name.normalize("NFC").toLowerCase() === wanted)) continue;
          try {
            const decoded = await decodeWebFont(new Uint8Array(await readFile(file)));
            const tables = new Map(
              [...directory(decoded)].map(([tag, record]) => [
                tag,
                decoded.subarray(record.offset, record.offset + record.length),
              ]),
            );
            const face = faceInfo(file, 0, tables);
            candidates = face ? [face] : [];
          } catch {
            // A damaged web font is skipped like a damaged .ttf in faces().
            continue;
          }
        } else candidates = await faces(file);
        for (const face of candidates)
          if (face.families.some((name) => name.toLowerCase() === wanted) && (!best || compare(face, best) < 0))
            best = face;
      }
    // A family in a fontPath folder wins over the same family installed on the system.
    if (best) break;
  }
  const searched = `${options.fontPath?.length ? `the font path (${options.fontPath.join(", ")})` : "no font path"}${options.ignoreSystemFonts ? ", with system fonts ignored" : " or the system fonts"}`;
  if (!best) {
    throw new FigureFontFileError(`Cannot find the font family ${family} in ${searched}.`);
  }
  const file = new Uint8Array(await readFile(best.file));
  const bytes = text(file.subarray(0, 4)) === "ttcf" ? standalone(file, best.offset) : file;
  return inspectFigureFont(bytes, best.file, family);
}

/** Decode and inspect one font supplied as bytes, without searching local font folders. */
export async function inspectFigureFont(
  input: Uint8Array,
  file = "(memory)",
  preferredFamily?: string,
): Promise<FoundFont> {
  const bytes = await decodeWebFont(input);
  if (!SFNT.has(text(bytes.subarray(0, 4))) || bytes.length < 12)
    throw new FigureFontFileError(`${file} is not a standalone TrueType or OpenType font.`);
  const header = view(bytes);
  if (12 + header.getUint16(4) * 16 > bytes.length)
    throw new FigureFontFileError(`${file} has a truncated font directory.`);
  const tables = directory(bytes);
  for (const [tag, record] of tables) {
    if (record.offset + record.length > bytes.length)
      throw new FigureFontFileError(`${file} has a truncated ${tag} table.`);
  }
  for (const [tag, minimum] of [
    ["name", 6],
    ["OS/2", 64],
    ["head", 54],
    ["hhea", 36],
    ["maxp", 6],
    ["cmap", 4],
  ] as const) {
    if ((tables.get(tag)?.length ?? 0) < minimum)
      throw new FigureFontFileError(`${file} has no readable ${tag} table.`);
  }
  // The loops above checked that every listed table lies inside the file.
  const table = (tag: string) => {
    const record = tables.get(tag);
    return record ? bytes.subarray(record.offset, record.offset + record.length) : undefined;
  };
  const wanted = preferredFamily?.normalize("NFC").toLowerCase();
  const names = familyNames(table("name") ?? new Uint8Array(6));
  const ownName = names.find((candidate) => candidate.normalize("NFC").toLowerCase() === wanted) ?? names[0];
  if (!ownName) throw new FigureFontFileError(`${file} has no readable font family name.`);
  const fvar = table("fvar");
  const axes = fvar ? variationAxes(fvar, file) : new Map<string, [number, number]>();
  // Figures draw variable faces at weight 400, upright: refuse a face whose axes cannot get there.
  for (const [tag, target] of [
    ["wght", 400],
    ["ital", 0],
    ["slnt", 0],
  ] as const) {
    const [minimum, maximum] = axes.get(tag) ?? [target, target];
    if (minimum > target || maximum < target)
      throw new FigureFontFileError(
        `${ownName} cannot draw upright weight 400: its ${tag} axis does not include ${target}.`,
        "variable-axis",
      );
  }
  const os2 = view(table("OS/2") ?? new Uint8Array(64));
  const fsType = os2.getUint16(8);
  const restricted = restriction(fsType);
  return {
    family: ownName,
    file,
    bytes,
    noSubset: (fsType & 0x100) !== 0,
    serif: isSerif(os2),
    warning: restricted
      ? `${file} allows only ${RESTRICTION_TEXT[restricted]} (OS/2 fsType 0x${fsType.toString(16).padStart(4, "0")}). It is embedded anyway: check that the font's license lets you share the figure.`
      : undefined,
    restriction: restricted,
    axes: [...axes.keys()],
  };
}
