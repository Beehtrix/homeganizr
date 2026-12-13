import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const src = join(__dirname, "..");
const tokensFile = "styles/tokens.css";
const skip = new Set(["api/gen", tokensFile, "styles/tokens.test.ts"]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    const rel = relative(src, full);
    if (skip.has(rel)) return [];
    if (statSync(full).isDirectory()) return files(full);
    return /\.(css|tsx?)$/.test(name) ? [full] : [];
  });
}

// ---- What counts as a raw colour -------------------------------------------------------------

const NAMED_COLOURS = (
  "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood " +
  "cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray " +
  "darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen " +
  "darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue " +
  "firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew " +
  "hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan " +
  "lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray " +
  "lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue " +
  "mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred " +
  "midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid " +
  "palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple " +
  "rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue " +
  "slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white " +
  "whitesmoke yellow yellowgreen canvas canvastext highlight highlighttext linktext buttonface buttontext field " +
  "fieldtext graytext mark marktext selecteditem selecteditemtext accentcolor accentcolortext visitedtext activetext"
).split(" ");
const NAMED = new RegExp(`(?<![\\w-])(?:${NAMED_COLOURS.join("|")})(?![\\w-])`, "i");
const HEX = /#[0-9a-f]{3,8}(?![\w-])/i;
const COLOUR_FUNCTION =
  /(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark|device-cmyk)\s*\(/i;

/** True if a CSS declaration value (the part after the colon) holds a raw colour. Anything inside var() or url() is ignored. */
export function valueHasRawColour(value: string): boolean {
  const plain = value.replace(/url\([^)]*\)/gi, " ").replace(/var\(\s*--[\w-]+\s*(?:,[^)]*)?\)/gi, " ");
  return HEX.test(plain) || COLOUR_FUNCTION.test(plain) || NAMED.test(plain);
}

const noComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));

/** Declarations in a stylesheet: [line, value]. A value may span lines. */
function cssDeclarations(css: string): [number, string][] {
  const out: [number, string][] = [];
  const text = noComments(css);
  const re = /(?:^|[;{}\n])\s*(?!@)([a-z-]+)\s*:\s*([^;{}]+)/gi;
  for (const m of text.matchAll(re)) {
    const line = text.slice(0, m.index! + m[0].indexOf(m[2])).split("\n").length;
    out.push([line, m[2]]);
  }
  return out;
}

const COLOUR_PROPERTY =
  "color|background(?:Color|Image)?|border(?:Top|Right|Bottom|Left)?(?:Color)?|outline(?:Color)?|fill|stroke|boxShadow|textShadow|caretColor|accentColor|borderColor|filter|stopColor|floodColor";
/** In TypeScript: inline style objects and attributes such as fill="red". */
const SVG_ATTRIBUTE = "fill|stroke|stopColor|floodColor";
const TS_COLOUR_ASSIGNMENT = new RegExp(
  `(?<![\\w-])(?:(?:${COLOUR_PROPERTY})\\s*:|(?:${SVG_ATTRIBUTE})\\s*=\\s*\\{?)\\s*(["'\`])([^"'\`]*)\\1`,
  "gi",
);

function tsOffences(source: string): [number, string][] {
  const out: [number, string][] = [];
  source.split("\n").forEach((line, i) => {
    if (COLOUR_FUNCTION.test(line) && /["'`]/.test(line)) out.push([i + 1, line]);
    else if (HEX.test(line) && !/\b(?:href|to)\s*=/.test(line) && /["'`]#/.test(line)) out.push([i + 1, line]);
    else {
      for (const m of line.matchAll(TS_COLOUR_ASSIGNMENT)) if (valueHasRawColour(m[2])) out.push([i + 1, line]);
    }
  });
  return out;
}

function offences(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const found = file.endsWith(".css")
    ? cssDeclarations(text).filter(([, v]) => valueHasRawColour(v))
    : tsOffences(text);
  const lines = text.split("\n");
  return found.map(([n]) => `${relative(src, file)}:${n}: ${lines[n - 1].trim()}`);
}

// ---- The checks ------------------------------------------------------------------------------

test("raw colour values live only in styles/tokens.css", () => {
  expect(files(src).flatMap(offences)).toEqual([]);
});

test("components use semantic variables, never the palette level", () => {
  const found = files(src).flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line, i) => (line.includes("--palette-") ? [`${relative(src, file)}:${i + 1}: ${line.trim()}`] : [])),
  );
  expect(found).toEqual([]);
});

test("every variable a component uses is defined somewhere", () => {
  const all = [join(src, tokensFile), ...files(src)];
  const defined = new Set<string>();
  const used: [string, string][] = [];
  for (const file of all) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/(?<![\w-])(--[\w-]+)\s*:/g)) defined.add(m[1]);
    // custom properties set from TypeScript: style={{ "--x": ... }}
    for (const m of text.matchAll(/["'](--[\w-]+)["']\s*:/g)) defined.add(m[1]);
    for (const m of text.matchAll(/var\(\s*(--[\w-]+)/g)) used.push([relative(src, file), m[1]]);
  }
  expect(used.filter(([, name]) => !defined.has(name)).map(([f, n]) => `${f}: ${n}`)).toEqual([]);
});

test("the check catches raw colours in CSS values", () => {
  for (const value of [
    "#ff2e9a",
    "#FFF",
    "red",
    "RED",
    "1px solid white",
    "rebeccapurple",
    "rgba(0, 0, 0, 0.5)",
    "RGB(0 0 0)",
    "rgb (0 0 0)",
    "hsl(10 20% 30%)",
    "hwb(10 20% 30%)",
    "oklch(0.7 0.1 200)",
    "color-mix(in srgb, var(--surface-card), red)",
    "color-mix(in srgb, var(--surface-card) 50%, var(--surface-page))",
    "light-dark(var(--a), var(--b))",
    "0 0 4px var(--state-glow), 0 0 0 2px teal",
    "linear-gradient(to bottom, var(--surface-card) 0%, black 70%)",
  ]) {
    expect(valueHasRawColour(value), value).toBe(true);
  }
});

test("the check lets semantic variables and keywords through", () => {
  for (const value of [
    "var(--text-strong)",
    "var(--text-strong, var(--text-dim))",
    "2px solid var(--border-key)",
    "transparent",
    "currentColor",
    "inherit",
    "inset 0 2px 0 var(--key-bevel), var(--depth) var(--depth) 0 0 var(--key-slab)",
    "var(--font-display), system-ui, sans-serif",
    "url(data:image/svg+xml;utf8,<svg fill='red'/>)",
    "calc(var(--depth) + 1px)",
  ]) {
    expect(valueHasRawColour(value), value).toBe(false);
  }
});

test("the check finds colours in stylesheets and in inline styles", () => {
  expect(cssDeclarations(".a { border-color: red; }").filter(([, v]) => valueHasRawColour(v))).toHaveLength(1);
  expect(cssDeclarations(".a {\n  color: red; /* red */\n}").filter(([, v]) => valueHasRawColour(v))).toHaveLength(1);
  expect(
    cssDeclarations(".a { color: var(--text-strong); } /* color: red; */").filter(([, v]) => valueHasRawColour(v)),
  ).toHaveLength(0);
  expect(tsOffences('<p style={{ color: "red" }} />')).toHaveLength(1);
  expect(tsOffences('<p style={{ background: "#fff" }} />')).toHaveLength(1);
  expect(tsOffences('<p style={{ color: "var(--text-strong)" }} />')).toHaveLength(0);
  expect(tsOffences('<path fill="red" />')).toHaveLength(1);
  expect(tsOffences('<path fill="currentColor" />')).toHaveLength(0);
  expect(tsOffences('<Chip name="Sam" color="yellow" />')).toHaveLength(0); // a marker name, not a CSS colour
  expect(tsOffences('<a href="#add">Add</a>')).toHaveLength(0);
});
