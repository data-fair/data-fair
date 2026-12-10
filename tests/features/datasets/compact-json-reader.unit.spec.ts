import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import { readCompactJson, CompactJsonError } from '@data-fair/data-fair-shared/compact-json/reader.ts'

const streamOf = (...chunks: (string | Uint8Array)[]) => new ReadableStream<Uint8Array>({
  start (c) {
    for (const x of chunks) c.enqueue(typeof x === 'string' ? new TextEncoder().encode(x) : x)
    c.close()
  }
})

test('reads head, rows and footer', async () => {
  const rows: any[] = []
  let head: any
  const env = await readCompactJson(streamOf('{"total":2,\n"columns":["a"],"rows":[\n[1],\n', '[2]\n],"next":"n"}'), { onHead: h => { head = h }, onRow: r => rows.push(r) })
  assert.deepEqual(rows, [[1], [2]])
  assert.equal(env.total, 2)
  assert.equal(env.next, 'n')
  assert.deepEqual(env.columns, ['a'])
  assert.equal(head.total, 2)
  assert.equal(head.next, undefined)
  assert.equal('rows' in env, false)
})

test('a multi-byte character split across chunks', async () => {
  const bytes = new TextEncoder().encode('{\n"columns":["a"],"rows":[\n["é"]\n]}')
  const cut = bytes.indexOf(0xC3) + 1
  const rows: any[] = []
  await readCompactJson(streamOf(bytes.slice(0, cut), bytes.slice(cut)), { onRow: r => rows.push(r) })
  assert.deepEqual(rows, [['é']])
})

test('a row split across chunks and a footer without final newline', async () => {
  const rows: any[] = []
  const env = await readCompactJson(streamOf('{\n"columns":["a"],"rows":[\n[1,', '"x"],\n[2]\n]', ',"total":5}'), { onRow: r => rows.push(r) })
  assert.deepEqual(rows, [[1, 'x'], [2]])
  assert.equal(env.total, 5)
})

test('error line gives a CompactJsonError with status and message', async () => {
  const rows: any[] = []
  await assert.rejects(
    readCompactJson(streamOf('{\n"columns":["a"],"rows":[\n[1],\n{"error":{"status":504,"message":"timeout"}}\n'), { onRow: r => rows.push(r) }),
    (err: any) => err instanceof CompactJsonError && err.status === 504 && err.message === 'timeout' && err.truncated === false
  )
  assert.deepEqual(rows, [[1]])
})

test('an unterminated error line, possibly split across chunks', async () => {
  const head = '{\n"columns":["a"],"rows":[\n[1]\n'
  for (const chunks of [[head + '{"error":{"status":500,"message":"boom"}}'], [head + '{"error":{"sta', 'tus":500,"message":"boom"}}']]) {
    await assert.rejects(
      readCompactJson(streamOf(...chunks), { onRow: () => {} }),
      (err: any) => err instanceof CompactJsonError && err.status === 500 && err.message === 'boom' && err.truncated === false
    )
  }
})

test('an error line cut mid-JSON gives a CompactJsonError', async () => {
  await assert.rejects(
    readCompactJson(streamOf('{\n"columns":["a"],"rows":[\n[1]\n{"error":{"status":500,"mess'), { onRow: () => {} }),
    (err: any) => err instanceof CompactJsonError && err.truncated === true
  )
})

test('a body cut inside the last line is truncated', async () => {
  await assert.rejects(
    readCompactJson(streamOf('{\n"columns":["a"],"rows":[\n[1]\n],"next":"abc'), { onRow: () => {} }),
    (err: any) => err instanceof CompactJsonError && err.truncated === true
  )
  await assert.rejects(
    readCompactJson(streamOf('{\n"columns":["a"],"rows":[\n[1]\n],"next":"abc"'), { onRow: () => {} }),
    (err: any) => err instanceof CompactJsonError && err.truncated === true
  )
})

test('body ending without a last line is truncated', async () => {
  await assert.rejects(
    readCompactJson(streamOf('{\n"columns":["a"],"rows":[\n[1],\n[2'), { onRow: () => {} }),
    (err: any) => err instanceof CompactJsonError && err.truncated === true
  )
  await assert.rejects(
    readCompactJson(streamOf(''), { onRow: () => {} }),
    (err: any) => err instanceof CompactJsonError && err.truncated === true
  )
})

test('a dicts key is refused', async () => {
  await assert.rejects(
    readCompactJson(streamOf('{\n"columns":["a"],"dicts":[["x"]],"rows":[\n[0]\n]}'), { onRow: () => {} }),
    /dicts/
  )
})

test('a column that is not a string is refused', async () => {
  await assert.rejects(
    readCompactJson(streamOf('{\n"columns":[{"key":"a"}],"rows":[\n[0]\n]}'), { onRow: () => {} }),
    /columns/
  )
})

test('the header split across network chunks', async () => {
  const rows: any[] = []
  const env = await readCompactJson(streamOf('{"to', 'tal":1,\n"col', 'umns":["a"],"ro', 'ws":[\n[1]\n]}'), { onRow: r => rows.push(r) })
  assert.deepEqual(rows, [[1]])
  assert.equal(env.total, 1)
})

test('a row before columns is refused', async () => {
  await assert.rejects(
    readCompactJson(streamOf('{"total":1,\n"rows":[\n[0]\n]}'), { onRow: () => {} }),
    /columns/
  )
})

test('empty page', async () => {
  let calls = 0
  const env = await readCompactJson(streamOf('{"total":0,\n"columns":["a"],"rows":[\n]}'), { onRow: () => { calls++ } })
  assert.equal(calls, 0)
  assert.equal(env.total, 0)
})
