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
// and the modifier letter left arrowhead ˂ U+02C2. Each letter of
// "channel" is matched against its ASCII pair in either case plus the common
// lookalike letters from Cyrillic and Greek: c → Cyrillic с U+0441 /
// С U+0421; h → Cyrillic һ U+04BB / H U+04BA; a → Cyrillic а U+0430 /
// А U+0410 and Greek alpha U+03B1 / U+0391; n → Cyrillic н U+043D /
// Н U+041D and Greek nu U+03BD / U+039D; e → Cyrillic е U+0435 /
// Е U+0415 and Greek epsilon U+03B5 / U+0395; l has no common
// Cyrillic/Greek lookalike, so only l/L. This still does not catch
// lookalike letters from other scripts (e.g. fullwidth "ｃ" U+FF43 for "c")
// — a known limit.
const INVISIBLE = "\\p{Cf}\\p{M}\\u115F\\u1160\\u3164\\uFFA0";
const GAP = `[\\s${INVISIBLE}]*`;
// Per-letter classes: the ASCII letter in either case plus its Cyrillic and
// Greek lookalikes (see the note above).
const GLYPH = {
  c: "[cC\\u0441\\u0421]",
  h: "[hH\\u04BB\\u04BA]",
  a: "[aA\\u0430\\u0410\\u03B1\\u0391]",
  n: "[nN\\u043D\\u041D\\u03BD\\u039D]",
  e: "[eE\\u0435\\u0415\\u03B5\\u0395]",
  l: "[lL]",
} as const;
type Glyph = keyof typeof GLYPH;
const WORD = ([..."channe"] as Glyph[])
  .map((g) => `${GLYPH[g]}[${INVISIBLE}]*`)
  .join("") + GLYPH.l;
const OPEN = "[<\\uFF1C\\uFE64\\u2039\\u3008\\u2329\\u27E8\\u00AB\\u276E\\u02C2]";
// GAP\/?GAP (two independent [.]* runs with nothing required between them)
// is quadratic: with no "/" and no "channel" following, the engine tries every
// split point between the two runs before giving up. Folding the slash and
// its trailing gap into one optional group leaves a single greedy run to
// backtrack, not two -- same matches, linear time. WORD doesn't share this
// shape: each of its [INVISIBLE]* runs sits between two required letter
// classes (c, h, a, n, n, e, each one character), so there's only ever one
// way to place it.
const TAG_RE = new RegExp(`${OPEN}(${GAP}(?:\\/${GAP})?${WORD})`, "giu");

export function escapeChannelTags(text: string): string {
  return text.replace(TAG_RE, "&lt;$1");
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
