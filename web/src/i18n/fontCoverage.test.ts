import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, resolve } from "node:path";
import { brotliDecompressSync, inflateSync } from "node:zlib";
import { entriesOf, keysUsedInCode, pluralSuffix, type KeyUse } from "../../scripts/i18n-check";
import en from "../locales/en.json";
import fr from "../locales/fr.json";
import es from "../locales/es.json";
import { languages } from "./languages";

// Read only the OpenType cmap table from the shipped web fonts. A CSS range or
// a successful browser render can include characters that the font cannot draw.
function woffCmap(font: Buffer): Buffer {
  const tableCount = font.readUInt16BE(12);
  for (let offset = 44; offset < 44 + tableCount * 20; offset += 20) {
    if (font.toString("ascii", offset, offset + 4) !== "cmap") continue;
    const start = font.readUInt32BE(offset + 4);
    const length = font.readUInt32BE(offset + 8);
    const table = font.subarray(start, start + length);
    return length === font.readUInt32BE(offset + 12) ? table : inflateSync(table);
  }
  throw new Error("Missing WOFF cmap table");
}

// https://www.w3.org/TR/WOFF2/#table_dir_format
function woff2Cmap(font: Buffer): Buffer {
  let directory = 48;
  function readLength() {
    let length = 0;
    for (let index = 0; index < 5; index++) {
      const byte = font.readUInt8(directory++);
      length = length * 128 + (byte & 0x7f);
      if (byte < 128) return length;
    }
    throw new Error("Invalid WOFF2 table length");
  }

  if (font.toString("ascii", 4, 8) === "ttcf") throw new Error("Expected a single WOFF2 font");
  let offset = 0;
  let cmap: { start: number; end: number } | undefined;
  for (let index = 0; index < font.readUInt16BE(12); index++) {
    const flags = font.readUInt8(directory++);
    const tag = flags & 0x3f;
    const version = flags >> 6;
    const customTag = tag === 63 ? font.toString("ascii", directory, directory + 4) : undefined;
    if (customTag !== undefined) directory += 4;
    // glyf and loca use version 3 for the null transform. Other tables use 0.
    const outline = tag === 10 || tag === 11 || customTag === "glyf" || customTag === "loca";
    const originalLength = readLength();
    const length = version === (outline ? 3 : 0) ? originalLength : readLength();
    if (tag === 0 || customTag === "cmap") cmap = { start: offset, end: offset + length };
    offset += length;
  }
  if (!cmap) throw new Error("Missing WOFF2 cmap table");
  const tables = brotliDecompressSync(font.subarray(directory, directory + font.readUInt32BE(20)));
  return tables.subarray(cmap.start, cmap.end);
}

// https://learn.microsoft.com/en-us/typography/opentype/spec/cmap
function unicodeCmap(font: Buffer): (point: number) => boolean {
  const signature = font.toString("ascii", 0, 4);
  if (signature !== "wOFF" && signature !== "wOF2") throw new Error("Expected WOFF or WOFF2");
  const cmap = signature === "wOF2" ? woff2Cmap(font) : woffCmap(font);
  const subtables: Buffer[] = [];
  for (let index = 0; index < cmap.readUInt16BE(2); index++) {
    const record = 4 + index * 8;
    const platform = cmap.readUInt16BE(record);
    const encoding = cmap.readUInt16BE(record + 2);
    if (platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10))) {
      subtables.push(cmap.subarray(cmap.readUInt32BE(record + 4)));
    }
  }

  const full = subtables.find((table) => table.readUInt16BE(0) === 12);
  if (full) {
    return (point) => {
      for (let index = 0; index < full.readUInt32BE(12); index++) {
        const group = 16 + index * 12;
        const start = full.readUInt32BE(group);
        if (point < start) return false;
        if (point <= full.readUInt32BE(group + 4)) return full.readUInt32BE(group + 8) + point - start !== 0;
      }
      return false;
    };
  }

  const bmp = subtables.find((table) => table.readUInt16BE(0) === 4);
  if (!bmp) throw new Error("Expected a format 4 or 12 Unicode cmap");
  const segmentBytes = bmp.readUInt16BE(6); // Two bytes per segment in each array.
  const endCodes = 14;
  const startCodes = endCodes + segmentBytes + 2; // Skip reservedPad.
  const deltas = startCodes + segmentBytes;
  const rangeOffsets = deltas + segmentBytes;
  return (point) => {
    for (let segment = 0; segment < segmentBytes; segment += 2) {
      if (point > bmp.readUInt16BE(endCodes + segment)) continue;
      const start = bmp.readUInt16BE(startCodes + segment);
      if (point < start) return false;
      const delta = bmp.readInt16BE(deltas + segment);
      const rangeOffset = bmp.readUInt16BE(rangeOffsets + segment);
      if (rangeOffset === 0) return ((point + delta) & 0xffff) !== 0;
      const glyph = bmp.readUInt16BE(rangeOffsets + segment + rangeOffset + 2 * (point - start));
      return glyph !== 0 && ((glyph + delta) & 0xffff) !== 0;
    }
    return false;
  };
}

const { uses: keyUses } = keysUsedInCode(resolve(__dirname, ".."));

function catalogueCharacters(
  catalogues: Record<string, Record<string, unknown>>,
  keyUses: Pick<KeyUse, "key" | "kind">[],
) {
  const plainKeys = new Set<string>();
  const transKeys = new Set<string>();
  for (const { key, kind } of keyUses) {
    (kind === "trans" ? transKeys : plainKeys).add(key);
  }

  const characters = new Map<string, Set<string>>();
  for (const language of languages) {
    for (const { key, text } of entriesOf(catalogues[language])) {
      const base = key.replace(pluralSuffix, "");
      const onlyTrans = (transKeys.has(key) || transKeys.has(base)) && !plainKeys.has(key) && !plainKeys.has(base);
      const template = text.replace(/\{\{[^{}]*\}\}|[\t\n\r]/g, "");
      const literal = onlyTrans ? template.replace(/<\/?\w+\s*\/?>/g, "") : template;
      // Silkscreen labels also use CSS text-transform: uppercase.
      for (const character of literal + literal.toLocaleUpperCase(language)) {
        const uses = characters.get(character) ?? new Set<string>();
        uses.add(`${language}:${key}`);
        characters.set(character, uses);
      }
    }
  }
  return characters;
}

test("checks tag-shaped literal text in the plain sign-in prompt", () => {
  const key = "screens.signIn.press";
  expect(keyUses).toContainEqual(expect.objectContaining({ key, kind: "plain" }));
  const characters = catalogueCharacters(
    {
      en: {},
      es: {},
      fr: { screens: { signIn: { press: "Appuie sur <Start\u202F>" } } },
    },
    keyUses,
  );
  for (const character of ["\u202F", "<", ">", "S"]) {
    expect(characters.get(character)).toEqual(new Set([`fr:${key}`]));
  }
});

test("checks rich text and keeps component tags when the key also has a plain use", () => {
  const key = "screens.create.haveAccount";
  const catalogues = {
    en: {},
    es: {},
    fr: { screens: { create: { haveAccount: fr.screens.create.haveAccount } } },
  };
  const rich = catalogueCharacters(catalogues, keyUses);
  const mixed = catalogueCharacters(catalogues, [...keyUses, { key, kind: "plain" }]);
  for (const character of ["<", ">", "/"]) {
    expect(rich.has(character)).toBe(false);
    expect(mixed.get(character)).toEqual(new Set([`fr:${key}`]));
  }
  for (const character of ["à", "À", "\u00A0", "-"]) {
    expect(rich.get(character)).toEqual(new Set([`fr:${key}`]));
  }
});

const characters = catalogueCharacters({ en, fr, es }, keyUses);
const require = createRequire(import.meta.url);
const entryPoint = readFileSync(resolve(__dirname, "../main.tsx"), "utf8");
const cssImports = [...entryPoint.matchAll(/^\s*import ["']([^"']+\.css)["'];?\s*$/gm)].map((match) => match[1]);

test.each([
  ["bungee", 400],
  ["silkscreen", 400],
  ["silkscreen", 700],
])("%s %i covers the web catalogues", (family, weight) => {
  const faces = cssImports
    .filter((path) => path.startsWith(`@fontsource/${family}/`))
    .flatMap((path) => {
      const cssFile = require.resolve(path);
      const css = readFileSync(cssFile, "utf8");
      return [...css.matchAll(/@font-face\s*\{([^}]+)\}/g)]
        .map((match) => ({ cssFile, css: match[1] }))
        .filter(({ css }) => new RegExp(`font-weight:\\s*${weight}\\s*;`).test(css));
    });
  // Revisit this check if we split a face across Unicode ranges.
  expect(faces, "expected one imported face for this weight").toHaveLength(1);
  const [{ cssFile, css }] = faces;
  expect(css).not.toMatch(/unicode-range\s*:/);
  const assets = [...css.matchAll(/url\(["']?([^"'()]+\.woff2?)["']?\)/g)].map((match) => match[1]);
  expect(assets.length).toBeGreaterThan(0);

  const missing = assets.flatMap((asset) => {
    const hasGlyph = unicodeCmap(readFileSync(resolve(dirname(cssFile), asset)));
    return [...characters].flatMap(([character, uses]) => {
      const point = character.codePointAt(0)!;
      if (hasGlyph(point)) return [];
      const code = point.toString(16).toUpperCase().padStart(4, "0");
      return [`${basename(asset)} lacks ${JSON.stringify(character)} (U+${code}) in ${[...uses].join(", ")}`];
    });
  });
  expect(missing).toEqual([]);
});
