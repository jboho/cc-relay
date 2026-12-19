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
// and the modifier letter left arrowhead ˂ U+02C2. In the word itself this
// also catches a hand-picked list of Cyrillic and Greek lookalike letters —
// "<сhannel" with a Cyrillic "с" reads as a real tag to the model:
//   c: Cyrillic с U+0441, Greek lunate sigma ϲ U+03F2
//   h: Cyrillic һ U+04BB, Cyrillic н U+043D, Greek Η U+0397 / η U+03B7
//   a: Cyrillic а U+0430, Greek α U+03B1
//   n: Cyrillic н U+043D, Greek η U+03B7, Greek Ν U+039D
//   e: Cyrillic е U+0435, Greek Ε U+0395
//   l: Cyrillic palochka ӏ U+04CF, Cyrillic І U+0406, Greek Ι U+0399
// It is not the full Unicode confusables set: other lookalikes (Cyrillic п,
// Armenian, fullwidth or mathematical letters) remain a known limit.
const INVISIBLE = "\\p{Cf}\\p{M}\\u115F\\u1160\\u3164\\uFFA0";
const GAP = `[\\s${INVISIBLE}]*`;
// The "iu" flags fold case in every script, so each letter is listed in one
// case only. Folding adds a few harmless matches: Ν also takes ν, and Ι also
// takes ι, U+1FBE and the combining mark U+0345.
const LOOKALIKES: Record<"c" | "h" | "a" | "n" | "e" | "l", string> = {
  c: "cсϲ",
  h: "hһнη",
  a: "aаα",
  n: "nнηΝ",
  e: "eеΕ",
  l: "lӏІΙ",
};
const WORD =
  (["c", "h", "a", "n", "n", "e"] as const).map((c) => `[${LOOKALIKES[c]}][${INVISIBLE}]*`).join("") +
  `[${LOOKALIKES.l}]`;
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

// A seen-cache problem (a `seen.json.lock` that couldn't be taken, or a cache
// that couldn't be read or written) drops the message it belonged to. The
// matching log line goes to the channel's stderr, which ends up in Claude
// Code's MCP log where the user doesn't look, while the sender is told only
// that the hub handed the message on — so the session is told too, throttled
// by the caller. `text` is the original error's message, which names the
// file and what to do about it.
export function seenCacheNotice(text: string): ChannelNotification {
  return {
    method: "notifications/claude/channel",
    params: {
      content: escapeChannelTags(`cc-relay: ${text}`),
      meta: { notice: "seen_cache" },
    },
  };
}
