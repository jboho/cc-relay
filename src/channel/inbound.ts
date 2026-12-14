// Claude Code wraps channel content in <channel ...> tags. A peer that writes
// its own closing tag could make the rest of its text read as if it came from
// outside the channel, so any tag-shaped "channel" gets its "<" escaped.
// The model reads this text through its own tokenizer, not a strict parser,
// so a disguised tag still reads as "<channel" to it even when a literal
// string match would miss it. Between any characters this allows: invisible
// Unicode format characters (\p{Cf} — zero-width space, word joiner, soft
// hyphen, etc.), combining marks (\p{M} — combining accents, variation
// selectors), and four Hangul filler characters (U+115F, U+1160, U+3164,
// U+FFA0) that render invisible but fall in category Lo, so neither \p{Cf}
// nor \p{M} covers them. As the opening "<" this allows: fullwidth/small-form
// ＜ U+FF1C, ﹤ U+FE64; the CJK/mathematical angle brackets 〈 U+3008,
// 〈 U+2329, ⟨ U+27E8; the angle quotation marks ‹ U+2039, « U+00AB, ❮ U+276E;
// and the modifier letter left arrowhead ˂ U+02C2; UTS #39 lists exactly the
// first six as confusables for "<", the rest are extras. In the word itself
// the letters come from Unicode's confusables table (UTS #39, Unicode
// 16.0.0; the generator is scripts/gen-lookalikes.mjs), after NFKC
// normalization: fullwidth (ｃ U+FF43) and mathematical (𝐜 U+1D41C) forms
// fold to the plain letter, and compatibility characters such as lunate
// sigma ϲ U+03F2 fold to their canonical form. On top of the UTS #39 pairs
// the table adds lookalikes UTS #39 does not list but which still read as a
// real tag to a tokenizer: Cyrillic п U+043F (h and n), Armenian հ U+0570
// (h), ա U+0561 (a), ե U+0565 (e), ն U+0576 (n), լ U+056C (l), and for l the
// Latin capital I U+0049 and the digit 1 U+0031.
// The "iu" flags fold case in every script, so each letter is listed in one
// case only. Folding adds a few harmless matches: Ν also takes ν, Ι also
// takes ι, U+1FBE and the combining mark U+0345, and I also takes i.
const INVISIBLE = "\\p{Cf}\\p{M}\\u115F\\u1160\\u3164\\uFFA0";
const GAP = `[\\s${INVISIBLE}]*`;
const LOOKALIKES: Record<"c" | "h" | "a" | "n" | "e" | "l", string> = {
  c: "cсςц", // Cyrillic es U+0441, Greek final sigma U+03C2 (the NFKC fold of
  // ς U+03C2 / ϲ U+03F2), Cyrillic tse U+0446
  h: "hһнηпհ", // Cyrillic shha U+04BB, Cyrillic en U+043D, Greek eta U+03B7,
  // Cyrillic pe U+043F, Armenian hah U+0570
  a: "aαωаա", // Greek alpha U+03B1, Greek omega U+03C9, Cyrillic a U+0430,
  // Armenian ayb U+0561
  n: "n\u039D\u043D\u03B7\u043F\u0576", // Greek nu U+039D, Cyrillic en U+043D, Greek eta U+03B7, Cyrillic pe U+043F, Armenian nun U+0576
  e: "eΕеե", // Greek epsilon U+0395, Cyrillic ie U+0435, Armenian ech U+0565
  l: "lI1ӏІЇΙլ", // Latin capital i U+0049, digit 1 U+0031, Cyrillic palochka
  // U+04CF, Cyrillic i U+0406, i with diaeresis U+0407, Greek capital iota
  // U+0399, Armenian cheh U+056C
};
const WORD =
  (["c", "h", "a", "n", "n", "e"] as const).map((c) => `[${LOOKALIKES[c]}][${INVISIBLE}]*`).join("") +
  `[${LOOKALIKES.l}]`;
// All six UTS #39 confusables for "<" (the CJK/mathematical angle brackets,
// the small and fullwidth forms) plus four extras: the angle quotation marks
// U+2039, U+00AB, U+276E and the modifier letter left arrowhead U+02C2.
const OPEN = "[<\\uFF1C\\uFE64\\u2039\\u3008\\u2329\\u27E8\\u00AB\\u276E\\u02C2]";
// GAP\/?GAP (two independent [.]* runs with nothing required between them)
// is quadratic: with no "/" and no "channel" following, the engine tries every
// split point between the two runs before giving up. Folding the slash and
// its trailing gap into one optional group leaves a single greedy run to
// backtrack, not two -- same matches, linear time. WORD doesn't share this
// shape: each of its [INVISIBLE]* runs sits between two required letter
// classes, so there's only ever one way to place it. The one overlap (the l
// class's U+0345 is also in INVISIBLE) costs at most one step of backtracking.
const TAG_RE = new RegExp(`${OPEN}(${GAP}(?:\\/${GAP})?${WORD})`, "giu");

// NFKC first so fullwidth and mathematical lookalikes (and compatibility
// characters like lunate sigma) fold onto the plain letters in the table;
// the scan itself is one linear pass, and normalization is linear too. The
// trade-off: a peer's fullwidth or compatibility characters in ordinary
// text are likewise normalized in the delivered content.
export function escapeChannelTags(text: string): string {
  return text.normalize("NFKC").replace(TAG_RE, "&lt;$1");
}

export const INBOUND_PER_MIN = 10;
const WINDOW_MS = 60_000;

export type GateDecision = "deliver" | "notice" | "drop";

// Caps how much peer text reaches the model per minute, whatever the hub
// allows. The first message over the cap becomes a single notice so the
// session knows something was dropped; the rest of that burst are dropped.
export class InboundGate {
  private readonly times: number[] = [];
  private noticed = false;

  constructor(
    private readonly now: () => number,
    private readonly perMin = INBOUND_PER_MIN,
  ) {}

  admit(): GateDecision {
    const t = this.now();
    if (!Number.isFinite(t)) throw new RangeError("InboundGate: now() must return a finite clock value");
    while (this.times.length > 0 && (this.times[0] as number) <= t - WINDOW_MS) this.times.shift();
    if (this.times.length < this.perMin) {
      this.times.push(t);
      this.noticed = false;
      return "deliver";
    }
    if (this.noticed) return "drop";
    this.noticed = true;
    return "notice";
  }
}

export interface ChannelNotification {
  method: "notifications/claude/channel";
  params: { content: string; meta: Record<string, string> };
}

export function channelNotification(from: string, msgId: string, text: string): ChannelNotification {
  return {
    method: "notifications/claude/channel",
    params: { content: escapeChannelTags(text), meta: { from, msg_id: msgId } },
  };
}

export function rateLimitNotice(): ChannelNotification {
  return {
    method: "notifications/claude/channel",
    params: {
      content: `cc-relay: more than the per-minute limit of peer messages arrived; the rest are being dropped.`,
      meta: { notice: "rate_limited" },
    },
  };
}
