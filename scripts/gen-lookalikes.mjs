#!/usr/bin/env node
// Regenerate the LOOKALIKES table and the OPEN and SLASH classes in
// src/channel/inbound.ts from Unicode's confusables.txt (UTS #39).
//
// The committed table comes from the Unicode 16.0.0 file:
//   https://www.unicode.org/Public/security/16.0.0/confusables.txt
// After a new Unicode release, download that release's file and run
//   node scripts/gen-lookalikes.mjs /path/to/confusables.txt
// then replace the three constants with what it prints. Maintenance only: no
// runtime dependency.
//
// Each data line is "SOURCE ; TARGET ; MA # comment", where SOURCE looks like
// TARGET. The Latin letter is the target, so a line counts when its target is
// one of the six letters in either case, "<" or "/". A source whose target is
// several characters ending in "<" (≪ for "<<") also opens a tag, and one
// whose target is all slashes (⫽ for "//") also closes one. No source looks
// like two letters of "channel". Every counted source is a single code point
// (the script fails if that changes, since a regex character class can't hold
// a sequence).
//
// The runtime matches with the "iu" flags after normalizing input to NFKC, so
// each source is replaced by its NFKC form (fullwidth and mathematical letters
// fold to ASCII; lunate sigma U+03F2 folds to final sigma U+03C2), and a
// character the class already matches under case folding is left out. A
// source whose NFKC form is more than one character fails the script, since
// the class couldn't hold it.
//
// NFKC also composes: "c" plus a combining acute becomes the one letter
// U+0107, which the gap between letters (it allows combining marks) no longer
// sees. So every NFKC-stable character that decomposes to a table letter plus
// combining marks is added too.
//
// EXTRAS are lookalikes UTS #39 doesn't list for these letters but which
// still read as the letter to a model: issue 45 asked for Cyrillic п and the
// Armenian letters, and Cyrillic н and Greek η come from the older
// hand-written table.

import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("usage: node scripts/gen-lookalikes.mjs CONFUSABLES_TXT");
  process.exit(1);
}

const LETTERS = ["c", "h", "a", "n", "e", "l"];
const EXTRAS = {
  c: [],
  h: ["\u043D", "\u03B7", "\u043F"], // Cyrillic en, Greek eta, Cyrillic pe
  a: ["\u0561"], // Armenian ayb
  n: ["\u043D", "\u03B7", "\u043F", "\u0576"], // Cyrillic en, Greek eta, Cyrillic pe, Armenian nun
  e: ["\u0565"], // Armenian ech
  l: ["\u056C"], // Armenian cheh
};
// Angle brackets UTS #39 doesn't list as "<" lookalikes: CJK and mathematical
// angle brackets and the left guillemet. Fullwidth and small-form "<" need no
// entry: NFKC folds them to "<".
const BRACKET_EXTRAS = ["\u3008", "\u27E8", "\u00AB"];

const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
const version = text.match(/^# Version:\s*(\S+)/m)?.[1];
if (!version) throw new Error("no '# Version:' line: wrong file?");
const sources = new Map([...LETTERS, "<", "/"].map((k) => [k, []]));
for (const line of text.split("\n")) {
  const m = line.match(/^([0-9A-F ]+?)\s*;\s*([0-9A-F ]+?)\s*;\s*MA\b/);
  if (!m) continue;
  const target = String.fromCodePoint(...m[2].trim().split(/\s+/).map((h) => parseInt(h, 16)));
  const key = target.endsWith("<") ? "<" : /^\/+$/.test(target) ? "/" : target.toLowerCase();
  if (!sources.has(key)) continue;
  const src = m[1].trim().split(/\s+/);
  if (src.length !== 1) throw new Error(`multi-code-point source for ${JSON.stringify(target)}: ${m[1]}`);
  sources.get(key).push(String.fromCodePoint(parseInt(src[0], 16)));
}
if ([...sources.values()].some((s) => s.length === 0)) throw new Error("no confusables found for some target: wrong file?");

// Characters a regex character class can't hold literally.
const CLASS_SPECIAL = /[\\\]\[^-]/;

// The plain letter first, then each NFKC-stable form in code point order,
// skipping any the class built so far already matches (case folding).
function table(base, chars) {
  const out = [base];
  const forms = chars.map((ch) => ch.normalize("NFKC"));
  const long = forms.find((ch) => [...ch].length !== 1);
  if (long !== undefined) throw new Error(`a ${JSON.stringify(base)} lookalike normalizes to ${JSON.stringify(long)}, more than one character`);
  for (const ch of [...new Set(forms)].sort((x, y) => x.codePointAt(0) - y.codePointAt(0))) {
    if (CLASS_SPECIAL.test(ch)) throw new Error(`regex-special lookalike ${JSON.stringify(ch)} needs escaping`);
    if (new RegExp(`[${out.join("")}]`, "iu").test(ch)) continue;
    out.push(ch);
  }
  return withMarks(out);
}

function withMarks(out) {
  const base = new RegExp(`^[${out.join("")}]$`, "iu");
  const extra = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const ch = String.fromCodePoint(cp);
    if (ch.normalize("NFKC") !== ch) continue;
    const [first, ...rest] = ch.normalize("NFD");
    if (rest.length === 0 || !/^\p{M}+$/u.test(rest.join(""))) continue;
    if (base.test(first) && !base.test(ch) && !new RegExp(`[${extra.join("")}]`, "iu").test(ch)) extra.push(ch);
  }
  return [...out, ...extra];
}

function literal(chars) {
  const body = chars
    .map((ch) => (/^[a-z0-9<|/[\]]$/i.test(ch) ? ch : `\\u{${ch.codePointAt(0).toString(16).toUpperCase()}}`))
    .join("");
  return `"${body}"`;
}

console.log(`// Generated by scripts/gen-lookalikes.mjs from Unicode ${version} confusables.txt.`);
console.log('const LOOKALIKES: Record<"c" | "h" | "a" | "n" | "e" | "l", string> = {');
for (const k of LETTERS) console.log(`  ${k}: ${literal(table(k, [...sources.get(k), ...EXTRAS[k]]))},`);
console.log("};");
console.log(`const OPEN = ${literal(["[", ...table("<", [...sources.get("<"), ...BRACKET_EXTRAS]), "]"])};`);
console.log(`const SLASH = ${literal(["[", ...table("/", sources.get("/")), "]"])};`);
console.error(`Also set the Unicode version (${version}) in the comment above the tables and in README.md.`);
