import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { createHitSplitter } from '../../../api/src/datasets/es/hits-splitter.ts'

// the splitter hands each hit as pieces (views on the written parts; a hit spanning parts comes in several
// pieces, the last one flagged complete): reassemble them into whole hits
const collect = (onHit: (hit: Buffer) => void) => {
  let pieces: Buffer[] = []
  return (piece: Buffer, complete: boolean) => {
    pieces.push(piece)
    if (complete) { onHit(pieces.length === 1 ? pieces[0] : Buffer.concat(pieces)); pieces = [] }
  }
}

function mulberry32 (seed: number) { return function () { let t = seed += 0x6D2B79F5; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296 } }
const genHit = (r: () => number, i: number) => ({ _id: `id-${i}`, _score: null, sort: [i], _source: { a: { b: `d "${i}" }{`, c: i }, tags: [`t${i % 3}`, 'x]y', 'q\\z'], label: r() < 0.5 ? `l\n★ ${i}` : `p ${i}`, n: (i * 2654435761) % 1e6 } })
const envelope = (hits: any[], aggs?: any) => Buffer.from(JSON.stringify({ took: 3, timed_out: false, _shards: { total: 1 }, hits: { total: { value: hits.length, relation: 'eq' }, max_score: null, hits }, ...(aggs ? { aggregations: aggs } : {}) }))

test.describe('hits-splitter', () => {
  test('slices hits + recovers envelope across tiny chunks, 200 seeds', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const r = mulberry32(seed)
      const n = Math.floor(r() * 40)
      const hits = Array.from({ length: n }, (_, i) => genHit(r, i))
      const aggs = r() < 0.5 ? { totalCollapse: { value: n } } : undefined
      const buf = envelope(hits, aggs)
      const chunk = 1 + Math.floor(r() * 64)
      const got: any[] = []
      const sp = createHitSplitter(collect(b => got.push(JSON.parse(b.toString()))))
      for (let i = 0; i < buf.length; i += chunk) sp.write(buf.subarray(i, i + chunk))
      sp.end()
      assert.deepEqual(got, hits, `hits seed ${seed}`)
      const env = sp.envelope()
      assert.equal(env.hits.total.value, n, `total seed ${seed}`)
      assert.deepEqual(env.hits.hits, [], `skeleton empties hits seed ${seed}`)
      if (aggs) assert.deepEqual(env.aggregations, aggs, `aggs seed ${seed}`)
    }
  })

  test('closing quotes after backslash runs, short and long strings, split at every byte', () => {
    // a quote closes a string only after an even run of backslashes; the run, the quote and long string
    // contents (beyond any inline scan window) may each straddle two writes
    const values: string[] = []
    for (let n = 0; n <= 4; n++) {
      const run = '\\'.repeat(n)
      values.push(`x${run}`, `${run}"}{]`, `"${run}`, `${'y'.repeat(70)}${run}"{[${'z'.repeat(70)}${run}`)
    }
    const hits = values.map((v, i) => ({ _id: `${i}${v}`, _source: { [`k${v}`]: v, o: { v, a: [v, '}'] } }, sort: [i, v] }))
    const buf = envelope(hits)
    for (let i = 0; i <= buf.length; i += 1) {
      const got: any[] = []
      const sp = createHitSplitter(collect(b => got.push(JSON.parse(b.toString()))))
      sp.write(buf.subarray(0, i)); sp.write(buf.subarray(i)); sp.end()
      assert.deepEqual(got, hits, `split at ${i}`)
      assert.equal(sp.envelope().hits.total.value, hits.length, `envelope split at ${i}`)
    }
    // 1-byte writes: strings and backslash runs resumed across many writes
    const got: any[] = []
    const sp = createHitSplitter(collect(b => got.push(JSON.parse(b.toString()))))
    for (let i = 0; i < buf.length; i++) sp.write(buf.subarray(i, i + 1))
    sp.end()
    assert.deepEqual(got, hits, '1-byte writes')
  })

  test('a malformed string directly in the hits array keeps its escape across writes', () => {
    // not ES output: `"a\"` stays open over the split, so the envelope is unparseable, as before
    const body = Buffer.from('{"hits":{"hits":["a\\","b",{"_id":"x"}]}}')
    const at = body.indexOf('\\') + 1
    const emitted: Buffer[] = []
    const splitter = createHitSplitter(collect(b => emitted.push(b)))
    splitter.write(body.subarray(0, at)); splitter.write(body.subarray(at)); splitter.end()
    assert.equal(emitted.length, 0)
    assert.throws(() => splitter.envelope(), /unexpected ES response envelope/)
  })

  test('does not mis-anchor on a pre-hits key whose raw bytes contain "hits":[', () => {
    // key `weird"hits` serializes as `"weird\"hits"` — the raw bytes contain QUOTE h i t s QUOTE ':' '[',
    // which a naive needle matches. The anchor must skip it (inside a string) and find the real array.
    const body = Buffer.from('{"took":1,"weird\\"hits":[1,2],"hits":{"total":{"value":1},"hits":[{"_id":"a","_source":{}}]}}')
    const emitted: Buffer[] = []
    const splitter = createHitSplitter(collect(b => emitted.push(b)))
    splitter.write(body)
    splitter.end()
    assert.equal(emitted.length, 1)
    assert.equal(JSON.parse(emitted[0].toString())._id, 'a')
    assert.equal(splitter.envelope().hits.total.value, 1)
  })

  test('pieces are views on the written parts: no hit byte is copied', () => {
    const r = mulberry32(7)
    const hits = Array.from({ length: 30 }, (_, i) => genHit(r, i))
    const buf = envelope(hits)
    // parts owning their memory, as the socket hands them; a hit straddles every cut
    const parts: Buffer[] = []
    for (let i = 0; i < buf.length; i += 37) parts.push(Buffer.from(buf.subarray(i, i + 37)))
    const backings = new Set(parts.map(p => p.buffer))
    let pieceBytes = 0; let complete = 0
    const sp = createHitSplitter((piece, done) => {
      assert.ok(backings.has(piece.buffer as ArrayBuffer), 'a piece is a view on a written part')
      pieceBytes += piece.length
      if (done) complete++
    })
    for (const p of parts) sp.write(p)
    sp.end()
    assert.equal(complete, hits.length)
    assert.equal(pieceBytes, hits.reduce((sum, h) => sum + Buffer.byteLength(JSON.stringify(h)), 0))
  })

  test('envelope() surfaces a descriptive error on a non-ES body, not a bare SyntaxError', () => {
    const splitter = createHitSplitter(() => {})
    splitter.write(Buffer.from('this is not an ES response'))
    splitter.end()
    assert.throws(() => splitter.envelope(), /unexpected ES response envelope/)
  })
})
