// biome-ignore-all lint/correctness/noNodejsModules: the font search reads font folders; Poppler checks the PDF.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, deflateSync, constants as zlibConstants } from "node:zlib";
import fontkit, { type Font } from "@pdf-lib/fontkit";
import { decodePDFRawStream, PDFDict, PDFDocument, PDFName, PDFRawStream } from "pdf-lib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIGURE_FONT_FILES } from "../figure-fonts";
import { createFigureRenderer, type FigureFace, FigureFontFileError, type FigureFontReport } from "../figures";
import { createAuthor } from "../parse-authors";

const FIXTURES = fileURLToPath(new URL("fixtures/fonts/", import.meta.url));
const POPPLER = spawnSync("pdffonts", ["-v"]).error === undefined;

const fonts = async (face: FigureFace) =>
  new Uint8Array(await readFile(new URL(`../../fonts/${FIGURE_FONT_FILES[face].file}`, import.meta.url)));

function renderer(reports: FigureFontReport[] = []) {
  return createFigureRenderer({ fonts, onFont: (report) => reports.push(report) });
}

const authors = (...names: string[]) =>
  names.map((name) => createAuthor(name, { contributions: [{ role: "Software", score: 100 }] }));

const options = (font: string, fontPath = [FIXTURES]) => ({
  font,
  fontPath,
  ignoreSystemFonts: true,
  acronyms: false,
  horizontal: true,
});

/** The fonts an SVG embeds, by family, and the text each family's tspans draw. */
function svgFonts(svg: string) {
  const embedded = new Map<string, { type: string; bytes: Uint8Array; font: Font }>();
  for (const [, family = "", type = "", data = ""] of svg.matchAll(
    /font-family:'([^']+)';src:url\('data:font\/(\w+);base64,([^']+)'\)/g,
  )) {
    const bytes = new Uint8Array(Buffer.from(data, "base64"));
    embedded.set(family, { type, bytes, font: fontkit.create(bytes) });
  }
  const drawn = new Map<string, string>();
  for (const [, family = "", text = ""] of svg.matchAll(/<tspan font-family="'([^"]+)'">([^<]*)<\/tspan>/g))
    drawn.set(family, (drawn.get(family) ?? "") + text);
  return { embedded, drawn };
}

/** The font files a PDF embeds, by base font name. */
async function pdfFonts(pdf: Uint8Array): Promise<Map<string, Font>> {
  const document = await PDFDocument.load(pdf);
  const found = new Map<string, Font>();
  for (const [, object] of document.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFDict) || object.get(PDFName.of("Type"))?.toString() !== "/FontDescriptor") continue;
    const file = object.lookup(PDFName.of("FontFile2")) ?? object.lookup(PDFName.of("FontFile3"));
    if (!(file instanceof PDFRawStream)) continue;
    found.set(
      object.get(PDFName.of("FontName"))?.toString().slice(1) ?? "",
      fontkit.create(decodePDFRawStream(file).decode()),
    );
  }
  return found;
}

/** A font file's table tags. */
function tables(bytes: Uint8Array | undefined): string[] {
  const data = new DataView(bytes?.buffer ?? new ArrayBuffer(12), bytes?.byteOffset, bytes?.byteLength);
  return Array.from({ length: data.getUint16(4) }, (_, index) =>
    String.fromCharCode(...(bytes?.subarray(12 + index * 16, 16 + index * 16) ?? [])),
  );
}

/** A copy of a font whose name table holds only these family records: [platform, language, name ID, text]. */
function withNames(source: Uint8Array, records: [platform: 1 | 3, language: number, id: 1 | 16, text: string][]) {
  const strings = records.map(([platform, , , text]) =>
    platform === 1
      ? Uint8Array.from(text, (character) => (character === "é" ? 0x8e : character.charCodeAt(0)))
      : new Uint8Array(Buffer.from(text, "utf16le").swap16()),
  );
  const name = new Uint8Array(6 + records.length * 12 + strings.reduce((sum, bytes) => sum + bytes.length, 0));
  const data = new DataView(name.buffer);
  data.setUint16(2, records.length);
  data.setUint16(4, 6 + records.length * 12);
  let at = 0;
  for (const [index, [platform, language, id]] of records.entries()) {
    const record = 6 + index * 12;
    const bytes = strings[index] ?? new Uint8Array();
    for (const [offset, value] of [platform, platform === 1 ? 0 : 1, language, id, bytes.length, at].entries())
      data.setUint16(record + offset * 2, value);
    name.set(bytes, 6 + records.length * 12 + at);
    at += bytes.length;
  }
  const padded = Math.ceil(source.length / 4) * 4;
  const font = new Uint8Array(padded + name.length);
  font.set(source);
  font.set(name, padded);
  const record = 12 + tables(font).indexOf("name") * 16;
  new DataView(font.buffer).setUint32(record + 8, padded);
  new DataView(font.buffer).setUint32(record + 12, name.length);
  return font;
}

/** Characters whose glyph in this font has no outline. */
function blank(font: Font, text: string): string {
  return [...new Set(text.replace(/\s/g, ""))]
    .filter((character) => !font.glyphForCodePoint(character.codePointAt(0) ?? 0).path.toSVG())
    .join("");
}

/** Wrap an sfnt in WOFF, compressing each table independently. */
function woff(sfnt: Uint8Array): Uint8Array {
  const source = new DataView(sfnt.buffer, sfnt.byteOffset, sfnt.byteLength);
  const count = source.getUint16(4);
  const header = Buffer.alloc(44 + count * 20);
  header.write("wOFF");
  header.set(sfnt.subarray(0, 4), 4);
  header.writeUInt16BE(count, 12);
  header.writeUInt32BE(sfnt.length, 16);
  const chunks: Uint8Array[] = [header];
  let offset = header.length;
  for (let index = 0; index < count; index++) {
    const record = 12 + index * 16;
    const start = source.getUint32(record + 8);
    const length = source.getUint32(record + 12);
    const raw = sfnt.subarray(start, start + length);
    const compressed = deflateSync(raw);
    const table = compressed.length < length ? compressed : raw;
    const target = 44 + index * 20;
    header.set(sfnt.subarray(record, record + 8), target);
    header.writeUInt32BE(offset, target + 4);
    header.writeUInt32BE(table.length, target + 8);
    header.writeUInt32BE(length, target + 12);
    header.writeUInt32BE(source.getUint32(record + 4), target + 16);
    chunks.push(table);
    offset += table.length;
  }
  header.writeUInt32BE(offset, 8);
  return Buffer.concat(chunks);
}

describe("figures in a font family the caller names", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("draws Latin in the family, names it in SVG and PDF, and reports its file", async () => {
    const reports: FigureFontReport[] = [];
    const figures = renderer(reports);
    // Family names match in any case; the figure uses the font's own spelling.
    const svg = await figures.svg(authors("Ada Lovelace"), options("figure test"));
    const { embedded, drawn } = svgFonts(svg);
    expect(drawn.get("Figure Test")).toContain("Ada Lovelace");
    expect(embedded.get("Figure Test")?.type).toBe("ttf");
    expect(svg).not.toContain("Noto Sans");
    expect(reports).toEqual([{ family: "Figure Test", file: join(FIXTURES, "FigureTest-Regular.ttf") }]);
    const pdf = await figures.pdf(authors("Ada Lovelace"), options("Figure Test"));
    expect([...(await pdfFonts(pdf)).keys()]).toEqual(["CMCUST+FigureTest-Regular"]);
    // One search per renderer and family.
    expect(reports).toHaveLength(1);
    if (!POPPLER) return;
    expect(spawnSync("pdftotext", ["-", "-"], { input: pdf, encoding: "utf8" }).stdout).toContain("Ada Lovelace");
  });

  it("draws every glyph of a face with odd glyph offsets, which fontkit's subsetter truncated", async () => {
    const figures = renderer();
    const { embedded } = svgFonts(await figures.svg(authors("Ada Lovelace"), options("Figure Test")));
    const font = embedded.get("Figure Test")?.font;
    expect(font && blank(font, "Ada Lovelace Software")).toBe("");
    const pdf = await pdfFonts(await figures.pdf(authors("Ada Lovelace"), options("Figure Test")));
    const embeddedPdf = pdf.get("CMCUST+FigureTest-Regular");
    expect(embeddedPdf && blank(embeddedPdf, "Ada Lovelace Software")).toBe("");
  });

  it("embeds a CFF .otf face as a valid OpenType font in SVG and PDF", async () => {
    const figures = renderer();
    const { embedded } = svgFonts(await figures.svg(authors("Ada Lovelace"), options("Figure Test CFF")));
    const face = embedded.get("Figure Test CFF");
    expect(face?.type).toBe("otf");
    expect(String.fromCharCode(...(face?.bytes.subarray(0, 4) ?? []))).toBe("OTTO");
    expect(tables(face?.bytes)).toEqual(
      expect.arrayContaining(["CFF ", "cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post"]),
    );
    expect(face && blank(face.font, "Ada Lovelace")).toBe("");
    const pdf = await figures.pdf(authors("Ada Lovelace"), options("Figure Test CFF"));
    if (!POPPLER) return;
    const listed = spawnSync("pdffonts", ["-"], { input: pdf, encoding: "utf8" });
    expect(listed.stdout).toMatch(/CMCUST\+FigureTestCFF-Regular\s+CID Type 0C \(OT\)/);
    expect(listed.stderr).toBe("");
  });

  it("refuses a CID-keyed CFF font whose CIDs are not its glyph ids in PDF, and draws it in SVG", async () => {
    const figures = renderer();
    expect(
      svgFonts(await figures.svg(authors("Ada 中文"), options("Figure Test CID"))).drawn.get("Figure Test CID"),
    ).toContain("Ada");
    await expect(figures.pdf(authors("Ada 中文"), options("Figure Test CID"))).rejects.toThrow(
      /CIDs differ from its glyph ids/,
    );
  });

  it("embeds a CID-keyed CFF font whose CIDs are its glyph ids in PDF", async () => {
    const pdf = await renderer().pdf(authors("ABBA"), options("Figure Test CID Identity"));
    expect([...(await pdfFonts(pdf)).keys()]).toContain("CMCUST+FigureTestCIDIdentity-Regular");
  });

  it("refuses a CFF2 font in PDF with its own reason", async () => {
    await expect(renderer().pdf(authors("Ada Lovelace"), options("Figure Test CFF2"))).rejects.toThrow(
      /Figure Test CFF2 is a CFF2 \(variable OpenType\) font/,
    );
  });

  it("refuses the fontFallback renderer option that fonts replaced", () => {
    expect(() => createFigureRenderer({ fontFallback: "https://example.org/fonts/" } as never)).toThrow(
      /takes fonts instead of fontFallback/,
    );
  });

  it("picks the upright regular face of a collection", async () => {
    const reports: FigureFontReport[] = [];
    const pdf = await renderer(reports).pdf(authors("Ada Lovelace"), options("Figure Test Collection"));
    expect([...(await pdfFonts(pdf)).keys()]).toEqual(["CMCUST+FigureTestCollection-Regular"]);
    expect(reports[0]?.file).toBe(join(FIXTURES, "FigureTestCollection.ttc"));
  });

  it("decodes WOFF2 before subsetting and draws it in SVG and PDF", async () => {
    const figures = renderer();
    const { embedded } = svgFonts(await figures.svg(authors("Ada"), options("Figure Test Web")));
    expect(embedded.get("Figure Test Web")?.font.numGlyphs).toBeGreaterThan(1);
    expect([...(await pdfFonts(await figures.pdf(authors("Ada"), options("Figure Test Web")))).keys()]).toEqual([
      "CMCUST+FigureTestWeb-Regular",
    ]);
  });

  it("ranks WOFF upright regular faces before earlier bold and italic files", async () => {
    const folder = mkdtempSync(join(tmpdir(), "credit-matrix-web-rank-"));
    try {
      const regular = new Uint8Array(readFileSync(join(FIXTURES, "FigureTest-Regular.ttf")));
      const bold = regular.slice();
      const italic = regular.slice();
      const table = (bytes: Uint8Array, tag: string) =>
        new DataView(bytes.buffer).getUint32(12 + tables(bytes).indexOf(tag) * 16 + 8);
      new DataView(bold.buffer).setUint16(table(bold, "OS/2") + 4, 700);
      new DataView(italic.buffer).setUint16(table(italic, "OS/2") + 62, 1);
      writeFileSync(join(folder, "a-bold.woff"), woff(bold));
      writeFileSync(join(folder, "b-italic.woff"), woff(italic));
      writeFileSync(join(folder, "z-regular.woff"), woff(regular));
      const reports: FigureFontReport[] = [];
      await renderer(reports).svg(authors("Ada"), options("Figure Test", [folder]));
      expect(reports[0]?.file).toBe(join(folder, "z-regular.woff"));
      // The regular web font also outranks a bold sfnt in the same search group.
      writeFileSync(join(folder, "a-bold.ttf"), bold);
      const mixed: FigureFontReport[] = [];
      await renderer(mixed).svg(authors("Ada"), options("Figure Test", [folder]));
      expect(mixed[0]?.file).toBe(join(folder, "z-regular.woff"));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("draws the same outlines and widths from WOFF, WOFF2 and TTF", async () => {
    const figures = renderer();
    const raw = new Uint8Array(readFileSync(join(FIXTURES, "FigureTest-Regular.ttf")));
    const web = new Uint8Array(readFileSync(join(FIXTURES, "FigureTestWeb-Regular.woff2")));
    const faces: Font[] = [];
    for (const fontData of [raw, woff(raw), web]) {
      const result = svgFonts(await figures.svg(authors("Ada Lovelace"), { fontData }));
      const face = [...result.embedded.values()][0]?.font;
      expect(face).toBeDefined();
      if (face) faces.push(face);
      const pdf = await pdfFonts(await figures.pdf(authors("Ada Lovelace"), { fontData }));
      expect([...pdf.values()][0]?.layout("Ada Lovelace").advanceWidth).toBe(face?.layout("Ada Lovelace").advanceWidth);
    }
    expect(faces.map((face) => face.layout("Ada Lovelace").advanceWidth)).toEqual(
      Array(3).fill(faces[0]?.layout("Ada Lovelace").advanceWidth),
    );
    expect(faces.map((face) => face.glyphForCodePoint(65).path.toSVG())).toEqual(
      Array(3).fill(faces[0]?.glyphForCodePoint(65).path.toSVG()),
    );
  });

  it("instances variable fonts at weight 400 even when the default is 100", async () => {
    const figures = renderer();
    const regular = svgFonts(await figures.svg(authors("Ada Lovelace"), options("Figure Test Variable"))).embedded.get(
      "Figure Test Variable",
    );
    const thin = svgFonts(await figures.svg(authors("Ada Lovelace"), options("Figure Test Thin"))).embedded.get(
      "Figure Test Thin",
    );
    expect(tables(thin?.bytes)).not.toContain("fvar");
    expect(thin?.font.layout("Ada Lovelace").advanceWidth).toBe(regular?.font.layout("Ada Lovelace").advanceWidth);
    expect(thin?.font.glyphForCodePoint(65).path.toSVG()).toBe(regular?.font.glyphForCodePoint(65).path.toSVG());
    const pdf = await pdfFonts(await figures.pdf(authors("Ada Lovelace"), options("Figure Test Thin")));
    expect([...pdf.values()][0]?.layout("Ada Lovelace").advanceWidth).toBe(
      thin?.font.layout("Ada Lovelace").advanceWidth,
    );
  });

  it("refuses a variable face whose axis range cannot reach weight 400", async () => {
    const fontData = new Uint8Array(readFileSync(join(FIXTURES, "FigureTestVariable.ttf")));
    const data = new DataView(fontData.buffer);
    const fvar = data.getUint32(12 + tables(fontData).indexOf("fvar") * 16 + 8);
    const axis = fvar + data.getUint16(fvar + 4);
    data.setInt32(axis + 4, 500 * 65536);
    await expect(renderer().svg(authors("Ada"), { fontData })).rejects.toThrow(/wght axis does not include 400/);
  });

  it("pins optical size to the label size and caches each instance separately", async () => {
    // Reuse the fixture's outline variation as an optical-size axis with a 6–32 point range.
    const fontData = new Uint8Array(readFileSync(join(FIXTURES, "FigureTestVariable.ttf")));
    const data = new DataView(fontData.buffer);
    const axisRecord = 12 + tables(fontData).indexOf("fvar") * 16;
    const fvar = data.getUint32(axisRecord + 8);
    const axis = fvar + data.getUint16(fvar + 4);
    fontData.set(Buffer.from("opsz"), axis);
    data.setInt32(axis + 4, 6 * 65536);
    data.setInt32(axis + 8, 10.5 * 65536);
    data.setInt32(axis + 12, 32 * 65536);
    const figures = renderer();
    const outline = async (fontSize: number) => {
      const result = svgFonts(await figures.svg(authors("Ada"), { fontData, fontSize }));
      return [...result.embedded.values()][0]?.font.glyphForCodePoint(65).path.toSVG();
    };
    const small = await outline(6);
    expect(await outline(32)).not.toBe(small);
    expect(await outline(6)).toBe(small);
  });

  it("keeps a font's name from ending the SVG's CSS string with a control character", async () => {
    const regular = new Uint8Array(readFileSync(join(FIXTURES, "FigureTest-Regular.ttf")));
    const family = "Evil\n;}text{fill:red}@font-face{font-family:beacon;src:url(https://example.invalid/b.woff)}x{";
    const fontData = withNames(regular, [[3, 0x409, 1, family]]);
    const svg = await renderer().svg(authors("Ada"), { fontData, fallback: "system" });
    const style = svg.match(/<style>[\s\S]*?<\/style>/)?.[0] ?? "";
    // One rule, the whole name inside its quoted family string.
    expect(style.match(/@font-face\{font-family:'/g)).toHaveLength(1);
    expect(style).toContain(`font-family:'${family.replace("\n", "")}';src:`);
  });

  it("prefers the Windows US English family name over Mac and other-language records", async () => {
    const { inspectFigureFont } = await import("../font-search");
    const regular = new Uint8Array(readFileSync(join(FIXTURES, "FigureTest-Regular.ttf")));
    const mac = withNames(regular, [
      [1, 0, 1, "Café Sans"],
      [3, 0x409, 1, "Café Sans"],
    ]);
    expect((await inspectFigureFont(mac)).family).toBe("Café Sans");
    const taiwan = withNames(regular, [
      [3, 0x404, 1, "咖啡黑體"],
      [3, 0x409, 1, "Cafe Sans"],
    ]);
    expect((await inspectFigureFont(taiwan)).family).toBe("Cafe Sans");
    // Mac Roman only: decoded as Mac Roman, not Latin-1.
    expect((await inspectFigureFont(withNames(regular, [[1, 0, 1, "Café Sans"]]))).family).toBe("Café Sans");
    // A typographic family only in Traditional Chinese: the US English family name leads.
    const localized = withNames(regular, [
      [3, 0x404, 16, "咖啡黑體"],
      [3, 0x409, 1, "Cafe Sans"],
    ]);
    expect((await inspectFigureFont(localized)).family).toBe("Cafe Sans");
  });

  it("refuses a heavy or malformed variable font when the file is checked, before any figure", async () => {
    const { inspectFigureFont } = await import("../font-search");
    const heavy = new Uint8Array(readFileSync(join(FIXTURES, "FigureTestVariable.ttf")));
    const data = new DataView(heavy.buffer);
    const fvarRecord = 12 + tables(heavy).indexOf("fvar") * 16;
    const fvar = data.getUint32(fvarRecord + 8);
    data.setInt32(fvar + data.getUint16(fvar + 4) + 4, 500 * 65536);
    const refused = await inspectFigureFont(heavy).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(FigureFontFileError);
    expect(refused).toMatchObject({
      code: "variable-axis",
      message: expect.stringMatching(/wght axis does not include 400/),
    });
    const short = new Uint8Array(readFileSync(join(FIXTURES, "FigureTestVariable.ttf")));
    new DataView(short.buffer).setUint32(fvarRecord + 12, 8);
    await expect(inspectFigureFont(short)).rejects.toThrow(/truncated fvar table/);
    const crossing = new Uint8Array(readFileSync(join(FIXTURES, "FigureTestVariable.ttf")));
    new DataView(crossing.buffer).setUint16(fvar + 8, 4000);
    await expect(inspectFigureFont(crossing)).rejects.toThrow(/truncated fvar table/);
  });

  it("finds and reports a variable font once across label sizes when it has no optical-size axis", async () => {
    const reports: FigureFontReport[] = [];
    const figures = renderer(reports);
    const fontData = new Uint8Array(readFileSync(join(FIXTURES, "FigureTestVariable.ttf")));
    for (const fontSize of [10.5, 11, 12, 10.5]) await figures.svg(authors("Ada"), { fontData, fontSize });
    expect(reports).toHaveLength(1);
  });

  it("instances a variable font again after the subsetter failed to load", async () => {
    let failures = 1;
    const figures = createFigureRenderer({
      fonts: (face) => {
        if (face === "harfbuzz-subset" && failures-- > 0) throw new Error("Offline.");
        return fonts(face);
      },
    });
    const fontData = new Uint8Array(readFileSync(join(FIXTURES, "FigureTestVariable.ttf")));
    await expect(figures.svg(authors("Ada"), { fontData })).rejects.toThrow(/Offline/);
    expect(svgFonts(await figures.svg(authors("Ada"), { fontData })).embedded.has("Figure Test Variable")).toBe(true);
  });

  it("skips a damaged web font of the family and uses its intact .ttf", async () => {
    const folder = mkdtempSync(join(tmpdir(), "credit-matrix-damaged-woff-"));
    try {
      const regular = new Uint8Array(readFileSync(join(FIXTURES, "FigureTest-Regular.ttf")));
      const damaged = woff(regular);
      // Point the glyf table's compressed data past the end; the name table stays readable for the search.
      const glyf = 44 + tables(regular).indexOf("glyf") * 20;
      new DataView(damaged.buffer, damaged.byteOffset).setUint32(glyf + 4, damaged.length);
      writeFileSync(join(folder, "a-broken.woff"), damaged);
      writeFileSync(join(folder, "z-regular.ttf"), regular);
      const reports: FigureFontReport[] = [];
      await renderer(reports).svg(authors("Ada"), options("Figure Test", [folder]));
      expect(reports[0]?.file).toBe(join(folder, "z-regular.ttf"));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("ranks a variable face by the weight its wght axis reaches, and matches names after NFC", async () => {
    const folder = mkdtempSync(join(tmpdir(), "credit-matrix-variable-rank-"));
    try {
      // A static Light face of the same family: by usWeightClass alone (100) the variable face would lose.
      const light = readFileSync(join(FIXTURES, "FigureTest-Regular.ttf"));
      light.writeUInt16BE(300, light.readUInt32BE(12 + tables(light).indexOf("OS/2") * 16 + 8) + 4);
      writeFileSync(join(folder, "a-light.ttf"), withNames(light, [[3, 0x409, 1, "Figure Test Thin"]]));
      copyFileSync(join(FIXTURES, "FigureTestThin.ttf"), join(folder, "z-variable.ttf"));
      const reports: FigureFontReport[] = [];
      await renderer(reports).svg(authors("Ada"), options("Figure Test Thin", [folder]));
      expect(reports[0]?.file).toBe(join(folder, "z-variable.ttf"));
      const regular = new Uint8Array(readFileSync(join(FIXTURES, "FigureTest-Regular.ttf")));
      writeFileSync(join(folder, "cafe.ttf"), withNames(regular, [[3, 0x409, 1, "Café Sans"]]));
      const decomposed: FigureFontReport[] = [];
      await renderer(decomposed).svg(authors("Ada"), options("Cafe\u0301 Sans", [folder]));
      expect(decomposed[0]).toMatchObject({ family: "Café Sans", file: join(folder, "cafe.ttf") });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("decodes WOFF in a browser without Node modules", async () => {
    const { inspectFigureFont } = await import("../font-search");
    const raw = new Uint8Array(readFileSync(join(FIXTURES, "FigureTest-Regular.ttf")));
    vi.stubGlobal("process", undefined);
    try {
      const found = await inspectFigureFont(woff(raw));
      expect(found.family).toBe("Figure Test");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("accepts font bytes without searching installed families", async () => {
    const figures = renderer();
    const fontData = new Uint8Array(readFileSync(join(FIXTURES, "FigureTest-Regular.ttf")));
    const svg = await figures.svg(authors("Ada"), { fontData });
    expect(svgFonts(svg).embedded.has("Figure Test")).toBe(true);
  });

  it("warns about a restricted-license font and embeds it anyway", async () => {
    const reports: FigureFontReport[] = [];
    const figures = renderer(reports);
    const { embedded } = svgFonts(await figures.svg(authors("Ada"), options("Figure Test Restricted")));
    expect(embedded.has("Figure Test Restricted")).toBe(true);
    expect(reports[0]?.warning).toMatch(/allows only restricted license embedding \(OS\/2 fsType 0x0002\)/);
    // Without an onFont hook, the warning goes to the console, once.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const quiet = createFigureRenderer({ fonts });
    await quiet.svg(authors("Ada"), options("Figure Test Restricted"));
    await quiet.pdf(authors("Ada"), options("Figure Test Restricted"));
    expect(warn).toHaveBeenCalledOnce();
  });

  it("embeds a no-subsetting font whole", async () => {
    const whole = fontkit.create(readFileSync(join(FIXTURES, "FigureTestNoSubset-Regular.ttf")));
    const figures = renderer();
    const { embedded } = svgFonts(await figures.svg(authors("Ada"), options("Figure Test No Subset")));
    expect(embedded.get("Figure Test No Subset")?.font.numGlyphs).toBe(whole.numGlyphs);
    const pdf = await pdfFonts(await figures.pdf(authors("Ada"), options("Figure Test No Subset")));
    // No subset tag, by PDF convention.
    expect(pdf.get("FigureTestNoSubset-Regular")?.numGlyphs).toBe(whole.numGlyphs);
  });

  // Root and Windows ignore mode 000, so the subfolder would stay readable and the test prove nothing.
  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "finds a family past an unreadable subfolder and a symlink loop in the font path",
    async () => {
      const folder = mkdtempSync(join(tmpdir(), "credit-matrix-font-path-"));
      try {
        mkdirSync(join(folder, "locked"));
        chmodSync(join(folder, "locked"), 0o000);
        symlinkSync(folder, join(folder, "loop"));
        mkdirSync(join(folder, "zz"));
        copyFileSync(join(FIXTURES, "FigureTest-Regular.ttf"), join(folder, "zz", "FigureTest-Regular.ttf"));
        const reports: FigureFontReport[] = [];
        await renderer(reports).svg(authors("Ada Lovelace"), options("Figure Test", [folder]));
        expect(reports.map(({ file }) => file)).toEqual([join(folder, "zz", "FigureTest-Regular.ttf")]);
      } finally {
        chmodSync(join(folder, "locked"), 0o700);
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );

  it("prefers the first font path even when a later folder has a closer weight", async () => {
    const folder = mkdtempSync(join(tmpdir(), "credit-matrix-font-path-"));
    try {
      const medium = readFileSync(join(FIXTURES, "FigureTest-Regular.ttf"));
      const os2 = tables(medium).indexOf("OS/2");
      expect(os2).toBeGreaterThanOrEqual(0);
      medium.writeUInt16BE(500, medium.readUInt32BE(12 + os2 * 16 + 8) + 4);
      const first = join(folder, "medium.ttf");
      writeFileSync(first, medium);
      const reports: FigureFontReport[] = [];
      await renderer(reports).svg(authors("Ada"), options("Figure Test", [folder, FIXTURES]));
      expect(reports[0]?.file).toBe(first);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("picks weights in CSS Fonts 4 order for 400: 401-500 up, then lighter down, then bolder up", async () => {
    const folder = mkdtempSync(join(tmpdir(), "credit-matrix-font-path-"));
    try {
      const regular = readFileSync(join(FIXTURES, "FigureTest-Regular.ttf"));
      const weightAt = regular.readUInt32BE(12 + tables(regular).indexOf("OS/2") * 16 + 8) + 4;
      for (const weight of [900, 600, 100, 300, 500, 450, 400]) {
        regular.writeUInt16BE(weight, weightAt);
        writeFileSync(join(folder, `${weight}.ttf`), regular);
      }
      const picked: string[] = [];
      for (let left = 7; left > 0; left--) {
        const reports: FigureFontReport[] = [];
        await renderer(reports).svg(authors("Ada"), options("Figure Test", [folder]));
        const file = reports[0]?.file ?? "";
        picked.push(file.slice(folder.length + 1));
        rmSync(file);
      }
      expect(picked).toEqual(["400.ttf", "450.ttf", "500.ttf", "300.ttf", "100.ttf", "600.ttf", "900.ttf"]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("names a custom family apart from a built-in fallback face of the same name", async () => {
    const folder = mkdtempSync(join(tmpdir(), "credit-matrix-font-path-"));
    try {
      copyFileSync(fileURLToPath(new URL("../../fonts/NotoSans-Regular.ttf", import.meta.url)), join(folder, "a.ttf"));
      const svg = await renderer().svg(authors("Ada 中"), options("noto sans", [folder]));
      const families = [...svg.matchAll(/@font-face\{font-family:'([^']+)'/g)].map(([, family]) => family);
      expect(new Set(families).size).toBe(families.length);
      expect(families).toContain("Noto Sans (custom)");
      // Quoted: unquoted, the parentheses make the CSS value invalid and a browser draws its default font.
      expect(svg).toContain(`<tspan font-family="'Noto Sans (custom)'">Ada </tspan>`);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("tags a custom family's PDF subset apart from a built-in face with the same PostScript name", async () => {
    const folder = mkdtempSync(join(tmpdir(), "credit-matrix-font-path-"));
    try {
      const thai = fileURLToPath(new URL("../../fonts/NotoSansThai-Regular.ttf", import.meta.url));
      copyFileSync(thai, join(folder, "a.ttf"));
      // Thai is shaped, so the built-in face draws it; the custom copy draws the Latin.
      const pdf = await renderer().pdf(authors("Ada สมชาย"), options("noto sans thai", [folder]));
      const document = await PDFDocument.load(pdf);
      const names = document.context
        .enumerateIndirectObjects()
        .map(([, object]) => object)
        .filter((object) => object instanceof PDFDict && object.get(PDFName.of("Subtype"))?.toString() === "/Type0")
        .map((object) => (object as PDFDict).get(PDFName.of("BaseFont"))?.toString())
        .filter((name) => name?.includes("NotoSansThai"));
      expect(names.sort()).toEqual(["/CMCUST+NotoSansThai-Regular", "/CMFIGR+NotoSansThai-Regular"]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("draws Hangul in a custom family that has it, not in Credit Figure KR", async () => {
    const folder = mkdtempSync(join(tmpdir(), "credit-matrix-font-path-"));
    try {
      copyFileSync(fileURLToPath(new URL("../../fonts/CreditFigureKR.ttf", import.meta.url)), join(folder, "a.ttf"));
      const { drawn } = svgFonts(await renderer().svg(authors("Ada 김연아"), options("credit figure kr", [folder])));
      expect(drawn.get("Credit Figure KR (custom)")).toContain("김연아");
      expect(drawn.has("Credit Figure KR")).toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("skips a collection whose header claims more faces than the file holds, reading only its bytes", async () => {
    const folder = mkdtempSync(join(tmpdir(), "credit-matrix-font-path-"));
    const header = new DataView(new ArrayBuffer(16));
    header.setUint32(0, 0x74746366); // "ttcf"
    header.setUint32(8, 2 ** 28);
    writeFileSync(join(folder, "a.ttc"), new Uint8Array(header.buffer));
    copyFileSync(join(FIXTURES, "FigureTest-Regular.ttf"), join(folder, "b.ttf"));
    const handle = await open(join(folder, "b.ttf"));
    const read = vi.spyOn(Object.getPrototypeOf(handle), "read");
    await handle.close();
    try {
      const svg = await renderer().svg(authors("Ada"), options("Figure Test", [folder]));
      expect(svgFonts(svg).drawn.get("Figure Test")).toContain("Ada");
      // A 2^28-face header once allocated a 1 GiB buffer to read the face list.
      const lengths = read.mock.calls.map((call) => Number(call[2] ?? 0));
      expect(Math.max(...lengths)).toBeLessThan(2 ** 20);
    } finally {
      read.mockRestore();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("skips a face whose table directory claims a table longer than the file", async () => {
    const folder = mkdtempSync(join(tmpdir(), "credit-matrix-font-path-"));
    const forged = readFileSync(join(FIXTURES, "FigureTest-Regular.ttf"));
    forged.writeUInt32BE(0xfffffff0, 12 + tables(forged).indexOf("name") * 16 + 12);
    writeFileSync(join(folder, "a.ttf"), forged);
    copyFileSync(join(FIXTURES, "FigureTest-Regular.ttf"), join(folder, "b.ttf"));
    const handle = await open(join(folder, "b.ttf"));
    const read = vi.spyOn(Object.getPrototypeOf(handle), "read");
    await handle.close();
    try {
      const reports: FigureFontReport[] = [];
      await renderer(reports).svg(authors("Ada"), options("Figure Test", [folder]));
      expect(reports[0]?.file).toBe(join(folder, "b.ttf"));
      const lengths = read.mock.calls.map((call) => Number(call[2] ?? 0));
      expect(Math.max(...lengths)).toBeLessThan(2 ** 20);
    } finally {
      read.mockRestore();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("stops reading a WOFF2 file whose Brotli stream expands past 64 MiB", async () => {
    // A name table naming the family, placed after 64 MiB of zeros in a stream that compresses to ~12 kB.
    const family = Buffer.from("Figure Test Bomb", "utf16le").swap16();
    const name = Buffer.alloc(18 + family.length);
    name.writeUInt16BE(1, 2);
    name.writeUInt16BE(18, 4);
    [3, 1, 0x409, 1, family.length, 0].forEach((value, index) => {
      name.writeUInt16BE(value, 6 + index * 2);
    });
    family.copy(name, 18);
    const padding = 2 ** 26;
    const stream = brotliCompressSync(Buffer.concat([Buffer.alloc(padding), name]), {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 1 },
    });
    // Directory: a 64 MiB head table (known index 1), then name (known index 5), lengths in UIntBase128.
    const directory = Buffer.from([1, 0xa0, 0x80, 0x80, 0x00, 5, name.length]);
    const header = Buffer.alloc(48);
    header.write("wOF2", 0, "latin1");
    header.write("true", 4, "latin1");
    header.writeUInt16BE(2, 12);
    header.writeUInt32BE(stream.length, 20);
    const folder = mkdtempSync(join(tmpdir(), "credit-matrix-font-path-"));
    writeFileSync(join(folder, "FigureTestBomb-Regular.woff2"), Buffer.concat([header, directory, stream]));
    try {
      await expect(renderer().svg(authors("Ada"), options("Figure Test Bomb", [folder]))).rejects.toThrow(
        `Cannot find the font family Figure Test Bomb in the font path (${folder}), with system fonts ignored.`,
      );
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("stops on a family it cannot find, never falling back", async () => {
    const figures = renderer();
    const missing = figures.pdf(authors("Ada"), options("No Such Family"));
    await expect(missing).rejects.toThrow(FigureFontFileError);
    await expect(missing).rejects.toThrow(
      `Cannot find the font family No Such Family in the font path (${FIXTURES}), with system fonts ignored.`,
    );
  });

  it("draws what the family lacks in the sans faces: Han in Credit Figure SC, ë in Noto Sans", async () => {
    const figures = renderer();
    const { drawn } = svgFonts(await figures.svg(authors("Zoë Chen 屠呦呦"), options("Figure Test")));
    expect(drawn.get("Figure Test")).toContain("Zo");
    expect(drawn.get("Noto Sans")).toBe("ë");
    expect(drawn.get("Credit Figure SC")).toBe("屠呦呦");
    const pdf = await pdfFonts(await figures.pdf(authors("Zoë Chen 屠呦呦"), options("Figure Test")));
    expect([...pdf.keys()].sort()).toEqual([
      "CMCUST+FigureTest-Regular",
      "CMFIGR+CreditFigureSC-Regular",
      "CMFIGR+NotoSans-Regular",
    ]);
  });

  it("falls back to the serif faces for a serif family, unless fontFallback says sans", async () => {
    const figures = renderer();
    const names = authors("Zoë محمد");
    const serif = svgFonts(await figures.svg(names, options("Figure Test Serif"))).drawn;
    expect(serif.get("Noto Serif")).toBe("ë");
    expect(serif.get("Noto Naskh Arabic")).toBe("محمد");
    const sans = svgFonts(await figures.svg(names, { ...options("Figure Test Serif"), fontFallback: "sans" })).drawn;
    expect(sans.get("Noto Sans")).toBe("ë");
    expect(sans.get("Noto Sans Arabic")).toBe("محمد");
    // A sans family takes serif fallbacks on request.
    const forced = svgFonts(await figures.svg(names, { ...options("Figure Test"), fontFallback: "serif" })).drawn;
    expect(forced.get("Noto Serif")).toBe("ë");
    const pdf = await pdfFonts(await figures.pdf(names, options("Figure Test Serif")));
    expect([...pdf.keys()].sort()).toEqual([
      "CMCUST+FigureTestSerif-Regular",
      "CMFIGR+NotoNaskhArabic-Regular",
      "CMFIGR+NotoSerif-Regular",
    ]);
  });

  describe.runIf(process.platform === "linux")("with system fonts", () => {
    /** A user font folder (XDG_DATA_HOME/fonts) holding a copy of the Figure Test face. */
    function userFonts(): string {
      const data = mkdtempSync(join(tmpdir(), "credit-matrix-fonts-"));
      mkdirSync(join(data, "fonts"));
      copyFileSync(join(FIXTURES, "FigureTest-Regular.ttf"), join(data, "fonts", "FigureTest-Regular.ttf"));
      vi.stubEnv("XDG_DATA_HOME", data);
      return data;
    }

    it("prefers a family in the font path over the same family installed on the system", async () => {
      const data = userFonts();
      try {
        const reports: FigureFontReport[] = [];
        await renderer(reports).svg(authors("Ada"), { ...options("Figure Test"), ignoreSystemFonts: false });
        expect(reports[0]?.file).toBe(join(FIXTURES, "FigureTest-Regular.ttf"));
      } finally {
        rmSync(data, { recursive: true });
      }
    }, 30_000);

    it("finds a system family unless system fonts are ignored", async () => {
      const data = userFonts();
      try {
        const reports: FigureFontReport[] = [];
        const system = { ...options("Figure Test", []), ignoreSystemFonts: false };
        await renderer(reports).svg(authors("Ada"), system);
        expect(reports[0]?.file).toBe(join(data, "fonts", "FigureTest-Regular.ttf"));
        await expect(renderer().svg(authors("Ada"), { ...system, ignoreSystemFonts: true })).rejects.toThrow(
          "Cannot find the font family Figure Test in no font path, with system fonts ignored.",
        );
      } finally {
        rmSync(data, { recursive: true });
      }
    }, 30_000);
  });
});
