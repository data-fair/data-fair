import { HitScanner } from '../../../../native-utils/index.js'

// Slices a raw ES `_search` response, written part by part, into: a prefix (through the `[` of the hits
// array), the hits, and a tail (from the `]`). The native scanner finds the boundaries (string contents
// skipped with memchr, its state carried across parts); this side only slices the written parts.
//
// No hit byte is copied: each hit reaches `onHit` as pieces, views on the written parts. A hit within one
// part is one piece; a hit spanning parts comes as one piece per part, the last one flagged `complete`.
// The caller keeps the parts alive as long as it holds the pieces.
export interface HitSplitter { write(part: Buffer): void, end(): void, envelope(): any, head(): any }
export type OnHitPiece = (piece: Buffer, complete: boolean) => void

// reused by every splitter: a scan is synchronous and its results are read before the next one
const ARRAY_START = 0; const ARRAY_END = 1; const SCANNED_TO = 2; const FIRST = 3
const out = new Int32Array(FIRST + 8192)

export function createHitSplitter (onHit: OnHitPiece): HitSplitter {
  const scanner = new HitScanner()
  let phase: 'prefix' | 'array' | 'tail' = 'prefix'
  const prefix: Buffer[] = []  // start .. '[' inclusive
  const tail: Buffer[] = []    // ']' inclusive .. end
  let prefixDone = false       // the `[` of the hits array was seen
  let head: any
  let inHit = false           // boundaries alternate start, end across parts

  return {
    write (part: Buffer) {
      if (!part.length) return
      if (phase === 'tail') { tail.push(part); return }
      let from = 0
      let pieceStart = 0       // an open hit continues from the start of this part
      for (;;) {
        const n = scanner.scan(part, from, out)
        if (phase === 'prefix') {
          const start = out[ARRAY_START]
          if (start === -1) { prefix.push(part); return }
          prefix.push(part.subarray(0, start))
          phase = 'array'
          prefixDone = true
        }
        for (let k = FIRST; k < FIRST + n; k++) {
          if (inHit) { onHit(part.subarray(pieceStart, out[k]), true); inHit = false } else { pieceStart = out[k]; inHit = true }
        }
        const end = out[ARRAY_END]
        if (end !== -1) { phase = 'tail'; tail.push(part.subarray(end)); return }
        from = out[SCANNED_TO]
        if (from >= part.length) break
      }
      if (inHit) onHit(part.subarray(pieceStart), false)
    },
    end () { if (phase === 'prefix') phase = 'tail' },
    head () {
      if (!prefixDone) return undefined
      // the prefix ends at the `[` of the hits array: close it and the objects holding it
      head ??= JSON.parse(Buffer.concat([...prefix, Buffer.from(']}}')]).toString())
      return head
    },
    envelope () {
      try {
        return JSON.parse(Buffer.concat([...prefix, ...tail]).toString())  // prefix ends '[', tail starts ']'
      } catch (err) {
        // fail loudly when the ES envelope-shape assumption breaks — a bare SyntaxError gives no hint that
        // the splitter mis-anchored or the response was not a JSON _search envelope at all
        throw new Error('hits-splitter: unexpected ES response envelope (prefix+tail does not parse)', { cause: err })
      }
    }
  }
}
