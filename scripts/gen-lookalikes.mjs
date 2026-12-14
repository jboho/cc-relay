#!/usr/bin/env node
// Regenerate the LOOKALIKES table (and the angle-bracket set) in
// src/channel/inbound.ts from Unicode's confusables.txt (UTS #39).
//
// The committed table was derived from the Unicode 16.0.0 file
// (https://www.unicode.org/Public/16.0.0/ucd/Confusables/confusables.txt).
// After a new Unicode release, download that release's confusables.txt and run
//   node scripts/gen-lookalikes.mjs /path/to/confusables.txt
// then diff the printed table against the committed one. No runtime
// dependency: this is a maintenance script only.
//
// Two simplifications, matching how the runtime regex works:
//  - UTS #39 lists confusables case-sensitively, but the runtime regex uses
//    the "iu" flags, which fold case in every script; each letter is kept in
//    one case.
//  - The runtime normalizes input to NFKC before matching, so compatibility
//    characters (e.g. lunate sigma U+03F2, fullwidth and mathematical forms)
//    fold onto their canonical letter and need no entry of their own; any
//    listed target that NFKC-folds to something else is dropped here.
//
// confusables.txt lines are "SOURCE ; TARGET1 ; TARGET2 ; # comment"; this
// script reads one source per line, which covers every line relevant to the
// ASCII letters and "<".
//
// The committed table also carries lookalikes UTS #39 does not list
// (Cyrillic п, Armenian letters, "I" and "1" for l, Greek final sigma/omega and
// Cyrillic es/tse for c, and four angle-bracket extras); those are merged in
// below as EXTRAS and are noted as extras in src/channel/inbound.ts.

import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("usage: node scripts/gen-lookalikes.mjs <confusables.txt>");
  process.exit(1);
}

const LETTERS = { c: "0063", h: "0068", a: "0061", n: "006E", e: "0065", l: "006C" };
const BRACKET = "003C";
// Lookalikes kept in the table but not listed by UTS #39 for these sources
// (hex, NFKC-stable): they still read as a real tag to a tokenizer. Greek eta is
// treated as both h- and n-shaped, matching the old table the tests pin.
const EXTRAS = {
  c: ["03C2", "0441", "0446"], // Greek final sigma, Cyrillic es, Cyrillic tse
  h: ["03B7", "043F", "0570"], // Greek eta, Cyrillic pe, Armenian hah
  a: ["03C9", "0561"], // Greek omega, Armenian ayb
  n: ["03B7", "043F", "0576"], // Greek eta, Cyrillic pe, Armenian nun
  e: ["0565"], // Armenian ech
  l: ["0049", "0031", "056C"], // Latin capital i, digit one, Armenian cheh
};

const sets = new Map(Object.entries(LETTERS).map(([k, hex]) => [k, new Set([hex])]));
const bracket = new Set([BRACKET]);

for (const line of readFileSync(file, "utf8").split("\n")) {
  const m = line.match(/^([0-9A-F]{4})\s*;\s*((?:[0-9A-F]{4}\s*;?\s*)+)/);
  if (!m) continue;
  const source = m[1];
  const targets = m[2].split(/\s*;\s*/).filter(Boolean);
  const letter = Object.keys(LETTERS).find((k) => LETTERS[k] === source);
  if (letter) for (const t of targets) sets.get(letter).add(t);
  if (source === BRACKET) for (const t of targets) bracket.add(t);
}

for (const [letter, hexes] of Object.entries(EXTRAS)) for (const h of hexes) sets.get(letter).add(h);

// NFKC-fold each entry (what the runtime sees), drop anything that folds away
// from itself, sort by code point, and print as a TS source snippet.
function chars(hexes) {
  return [...new Set(hexes.map((h) => String.fromCodePoint(parseInt(h, 16))))]
    .map((ch) => ch.normalize("NFKC"))
    .filter((ch) => ch.normalize("NFKC") === ch)
    .sort((x, y) => x.codePointAt(0) - y.codePointAt(0));
}
function esc(ch) {
  return ch.replace(/[&\\\u0000-\u001f]/g, (m) => (m === "&" ? "&amp;" : `\\u${m.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`));
}

console.log("// Generated from confusables.txt (UTS #39) — see header for caveats.");
console.log('const LOOKALIKES: Record<"c" | "h" | "a" | "n" | "e" | "l", string> = {');
for (const [key, hexes] of sets) {
  console.log(`  ${key}: "${esc(chars([...hexes]).join(""))}",`);
}
console.log("};");
console.log(`const BRACKET_LOOKALIKES = ${JSON.stringify(chars([...bracket]).join(""))};`);
