const QUOTE = 0x22; const BACKSLASH = 0x5c; const OBRACE = 0x7b; const CBRACE = 0x7d; const OBRACKET = 0x5b; const CBRACKET = 0x5d
export interface HitSplitter { write(chunk: Buffer): void, end(): void, envelope(): any }

const isWs = (c: number) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09

// Locate the byte just after the `[` of the REAL `"hits": [` — not a lookalike. Tracks JSON string context
// (so escaped-quote byte sequences inside keys/values never match) and brace/bracket depth (the inner hits
// key lives at brace-depth 2: root object → "hits" envelope object, outside any array). Returns -1 when the
// pattern is not (yet) complete in `b` — the caller re-scans once more bytes arrive (prefix is tiny).
function findHitsArrayStart (b: Buffer): number {
  let inStr = false; let esc = false; let depth = 0; let bracketDepth = 0; let strStart = -1
  for (let i = 0; i < b.length; i++) {
    const c = b[i]
    if (inStr) {
      if (esc) { esc = false; continue }
      if (c === BACKSLASH) { esc = true; continue }
      if (c !== QUOTE) continue
      inStr = false
      // candidate: the exact 4-byte key `hits` at brace-depth 2, outside any array
      if (depth === 2 && bracketDepth === 0 && i - strStart === 5 &&
        b[strStart + 1] === 0x68 && b[strStart + 2] === 0x69 && b[strStart + 3] === 0x74 && b[strStart + 4] === 0x73) {
        let j = i + 1
        while (j < b.length && isWs(b[j])) j++
        if (j < b.length && b[j] === 0x3a) {
          j++
          while (j < b.length && isWs(b[j])) j++
          if (j < b.length && b[j] === OBRACKET) return j + 1
        }
      }
    } else if (c === QUOTE) { inStr = true; strStart = i } else if (c === OBRACE) depth++
    else if (c === CBRACE) depth--
    else if (c === OBRACKET) bracketDepth++
    else if (c === CBRACKET) bracketDepth--
  }
  return -1
}

// Strings are most of the bytes of a hit: their contents are skipped, short ones by an inline loop and
// longer ones by the native Buffer.indexOf (memchr), instead of a JS state machine on every byte.
const INLINE_SCAN = 24

// Index of the quote closing the string whose contents start at `from`, or -1 when it is not in `b` yet.
// A quote is escaped when an odd run of backslashes precedes it; the run lies after the opening quote,
// which the caller keeps in `b`.
function closingQuote (b: Buffer, from: number): number {
  const len = b.length
  let q = from
  for (;;) {
    const lim = q + INLINE_SCAN < len ? q + INLINE_SCAN : len
    while (q < lim && b[q] !== QUOTE) q++
    if (q === lim) {
      if (lim === len) return -1
      q = b.indexOf(QUOTE, lim)
      if (q === -1) return -1
    }
    if (b[q - 1] !== BACKSLASH) return q
    let run = 1
    while (b[q - 1 - run] === BACKSLASH) run++
    if ((run & 1) === 0) return q
    q++
  }
}

export function createHitSplitter (onHit: (hitBytes: Buffer) => void): HitSplitter {
  let phase: 'prefix' | 'array' | 'tail' = 'prefix'
  let prefix: Buffer = Buffer.alloc(0)         // captured: start .. '[' inclusive
  const tail: Buffer[] = []                       // captured: ']' inclusive .. end
  // unconsumed bytes (from the start of the open hit), scan position in them, and the scan state
  let cur: Buffer = Buffer.alloc(0); let pos = 0
  let depth = 0; let inString = false; let hitStart = -1

  const scanArray = (chunk: Buffer) => {
    const b = cur.length ? Buffer.concat([cur, chunk]) : chunk
    const len = b.length
    // hot loop on locals, written back below
    let i = pos; let d = depth; let hs = hitStart; let open = 0
    if (inString) {
      const q = closingQuote(b, i)
      if (q === -1) i = len; else { inString = false; i = q + 1 }
    }
    while (i < len) {
      const c = b[i]
      if (c === QUOTE) {
        const q = closingQuote(b, i + 1)
        if (q === -1) { inString = true; open = i; i = len; break }
        i = q + 1; continue
      }
      if (c === OBRACE) { if (d === 0) hs = i; d++ } else if (c === CBRACE) { d--; if (d === 0) { onHit(b.subarray(hs, i + 1)); hs = -1 } } else if (c === CBRACKET && d === 0) { phase = 'tail'; tail.push(b.subarray(i)); return }
      i++
    }
    // an open string outside any hit (not ES output) keeps its backslash run for the escape check
    const keepFrom = hs >= 0 ? hs : inString ? open : i
    cur = b.subarray(keepFrom); pos = i - keepFrom; depth = d; hitStart = hs >= 0 ? hs - keepFrom : -1
  }

  return {
    write (chunk: Buffer) {
      if (phase === 'tail') { tail.push(chunk); return }
      if (phase === 'prefix') {
        prefix = prefix.length ? Buffer.concat([prefix, chunk]) : chunk
        const start = findHitsArrayStart(prefix); if (start === -1) return
        const rest = prefix.subarray(start); prefix = prefix.subarray(0, start)  // keep through '['
        phase = 'array'; scanArray(rest); return
      }
      scanArray(chunk)
    },
    end () { if (phase === 'prefix') phase = 'tail' },
    envelope () {
      try {
        return JSON.parse(Buffer.concat([prefix, ...tail]).toString())  // prefix ends '[', tail starts ']'
      } catch (err) {
        // fail loudly when the ES envelope-shape assumption breaks — a bare SyntaxError gives no hint that
        // the splitter mis-anchored or the response was not a JSON _search envelope at all
        throw new Error('hits-splitter: unexpected ES response envelope (prefix+tail does not parse)', { cause: err })
      }
    }
  }
}
