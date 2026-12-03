import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApp, ref, nextTick, watch, toRaw } from 'vue'
import { createUiNotif } from '@data-fair/lib-vue/ui-notif.js'
import { useEditFetch } from '../../../ui/src/composables/use-edit-fetch.ts'

type Doc = Record<string, any>
type Req = { method: string, id: string, body?: any }

// a fake API: PATCH merges (null removes the key), PUT replaces, a response can be held to order arrivals
const docs: Record<string, Doc> = {}
let requests: Req[] = []
let holds: { method: string, promise: Promise<void> }[] = []
let transform = (doc: Doc) => doc
let respond = (doc: Doc, _method: string): Doc | undefined => doc
let failGet = (_id: string) => false

const server = http.createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const id = req.url!.split('?')[0].slice(1)
  const body = raw ? JSON.parse(raw) : undefined
  requests.push({ method: req.method!, id, body })
  if (req.method === 'PATCH') {
    for (const [k, v] of Object.entries(body)) {
      if (v === null) delete docs[id][k]
      else docs[id][k] = v
    }
    docs[id] = transform(docs[id])
  }
  if (req.method === 'PUT') docs[id] = transform(body)
  // the state is read when the request arrives, a held response is then stale
  const payload = respond(docs[id], req.method!)
  const snapshot = payload === undefined ? undefined : JSON.stringify(payload)
  const held = holds.find(h => h.method === req.method)
  if (held) {
    holds = holds.filter(h => h !== held)
    await held.promise
  }
  if (req.method === 'GET' && failGet(id)) {
    res.writeHead(404)
    res.end('not found')
  } else if (snapshot === undefined) {
    res.writeHead(204)
    res.end()
  } else {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(snapshot)
  }
})

let base = ''
test.beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, resolve))
  base = `http://localhost:${(server.address() as AddressInfo).port}`
})
test.afterAll(() => { server.close() })
test.beforeEach(() => {
  requests = []
  holds = []
  transform = doc => doc
  respond = doc => doc
  failGet = () => false
})

const hold = (method: string) => {
  let release = () => {}
  holds.push({ method, promise: new Promise<void>(resolve => { release = resolve }) })
  return release
}
const until = async (condition: () => boolean) => {
  for (let i = 0; i < 400 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'condition not met in time')
}
// received by the server, its response may be held
const received = (method: string, count: number) => until(() => sent(method).length === count)
const sent = (method: string) => requests.filter(r => r.method === method)

const app = createApp({})
app.use(createUiNotif())
// notifications are caught: sending one needs a window
const quiet = { notifError: false, saveOptions: { catch: 'all' as const } }
const setup = <T>(fn: () => T) => app.runWithContext(fn)
const load = async (id: string, doc: Doc, options: Parameters<typeof useEditFetch>[1] = {}) => {
  docs[id] = structuredClone(doc)
  const url = ref(`${base}/${id}`)
  const edit = setup(() => useEditFetch<Doc>(url, { patch: true, ...quiet, ...options }))
  await until(() => !!edit.data.value && !edit.fetch.loading.value)
  return { edit, url, data: () => edit.data.value!, serverData: () => edit.serverData.value! }
}

test.describe('useEditFetch', () => {
  test('loads a document and saves the changed keys with a PATCH', async () => {
    const { edit, data } = await load('d1', { a: 'a0', b: 'b0', c: 'c0' })
    assert.deepStrictEqual(data(), { a: 'a0', b: 'b0', c: 'c0' })
    assert.strictEqual(edit.hasDiff.value, false)
    await edit.save.execute()
    assert.strictEqual(sent('PATCH').length, 0)

    data().a = 'a1'
    delete data().c
    assert.strictEqual(edit.hasDiff.value, true)
    await edit.save.execute()
    assert.deepStrictEqual(sent('PATCH').map(r => r.body), [{ a: 'a1', c: null }])
    assert.deepStrictEqual(docs.d1, { a: 'a1', b: 'b0' })
    assert.deepStrictEqual(data(), { a: 'a1', b: 'b0' })
    assert.strictEqual(edit.hasDiff.value, false)
    assert.strictEqual(sent('GET').length, 1)
  })

  test('saves the whole document with a PUT', async () => {
    const { edit, data } = await load('d1', { a: 'a0', b: 'b0' }, { patch: false })
    data().a = 'a1'
    await edit.save.execute()
    assert.deepStrictEqual(sent('PUT').map(r => r.body), [{ a: 'a1', b: 'b0' }])
    assert.strictEqual(edit.hasDiff.value, false)
  })

  test('takes the properties calculated by the server from the save response', async () => {
    transform = doc => ({ ...doc, updatedAt: 'now' })
    const { edit, data } = await load('d1', { a: 'a0' })
    data().a = 'a1'
    await edit.save.execute()
    assert.deepStrictEqual(data(), { a: 'a1', updatedAt: 'now' })
    assert.strictEqual(edit.hasDiff.value, false)
  })

  test('replaces the server state after a save, so a watcher of serverData sees it', async () => {
    const { edit, data } = await load('d1', { a: 'a0' })
    const seen: Doc[] = []
    watch(edit.serverData, s => { if (s) seen.push(structuredClone(toRaw(s))) })
    data().a = 'a1'
    await edit.save.execute()
    await nextTick()
    assert.deepStrictEqual(seen, [{ a: 'a1' }])
  })

  test('removes a key dropped by the save response instead of sending it back as null', async () => {
    const { edit, data } = await load('d1', { a: 'a0', errorStatus: 'failed' })
    transform = ({ errorStatus, ...doc }) => doc
    data().a = 'a1'
    await edit.save.execute()
    assert.deepStrictEqual(data(), { a: 'a1' })
    data().a = 'a2'
    await edit.save.execute()
    assert.deepStrictEqual(sent('PATCH').at(-1)!.body, { a: 'a2' })
  })

  test('refetches after the save when asked to or when the response is empty', async () => {
    for (const mode of ['fetchAfterSave', '204']) {
      requests = []
      const { edit, data } = await load('d1', { a: 'a0' }, { fetchAfterSave: mode === 'fetchAfterSave' })
      if (mode === '204') respond = (doc, method) => method === 'PATCH' ? undefined : doc
      transform = doc => ({ ...doc, updatedAt: 'now' })
      data().a = 'a1'
      await edit.save.execute()
      await nextTick()
      assert.deepStrictEqual(data(), { a: 'a1', updatedAt: 'now' }, mode)
      assert.strictEqual(edit.hasDiff.value, false, mode)
      assert.strictEqual(sent('GET').length, 2, mode)
    }
  })

  test('replaces the local edits on a refetch by default', async () => {
    const { edit, data } = await load('d1', { a: 'a0', b: 'b0' })
    data().a = 'typed'
    docs.d1.b = 'b1'
    await edit.fetch.refresh()
    await nextTick()
    assert.deepStrictEqual(data(), { a: 'a0', b: 'b1' })
  })

  test('cancel() brings the server state back', async () => {
    const { edit, data } = await load('d1', { a: 'a0', n: { x: 1 } })
    data().a = 'typed'
    data().n.x = 2
    data().added = true
    edit.cancel()
    assert.deepStrictEqual(data(), { a: 'a0', n: { x: 1 } })
    assert.strictEqual(edit.hasDiff.value, false)
  })

  test('refuses to save when the document on screen is not the one of the url', async () => {
    const { edit, url, data } = await load('d1', { a: 'a1' })
    docs.d2 = { a: 'a2' }
    failGet = id => id === 'd2'
    url.value = `${base}/d2`
    await until(() => !!edit.fetch.error.value)
    assert.ok(edit.fetch.error.value)
    data().a = 'typed on the d1 screen'
    await edit.save.execute()
    assert.match(edit.save.error.value ?? '', /not been fetched/)
    assert.strictEqual(sent('PATCH').length, 0)
    assert.deepStrictEqual(docs.d2, { a: 'a2' })
  })

  test('ignores the response of a save when the url changed while it travelled', async () => {
    const { edit, url, data, serverData } = await load('d1', { a: 'a1', b: 'b1' })
    docs.d2 = { a: 'a2', b: 'b2' }
    data().a = 'a1 edited'
    const release = hold('PATCH')
    const saving = edit.save.execute()
    await received('PATCH', 1)
    url.value = `${base}/d2`
    await until(() => edit.data.value?.a === 'a2')
    release()
    await saving
    await nextTick()
    assert.deepStrictEqual(docs.d1, { a: 'a1 edited', b: 'b1' })
    assert.deepStrictEqual(serverData(), { a: 'a2', b: 'b2' })
    assert.deepStrictEqual(data(), { a: 'a2', b: 'b2' })
    assert.strictEqual(edit.hasDiff.value, false)
  })

  test('does not show a stale refetch that left before a save and lands after it', async () => {
    const { edit, data, serverData } = await load('d1', { a: 'old' })
    const release = hold('GET')
    const refetch = edit.fetch.refresh()
    await received('GET', 2)
    data().a = 'new'
    const saving = edit.save.execute()
    await received('PATCH', 1)
    release()
    await refetch
    await saving
    await nextTick()
    assert.deepStrictEqual(docs.d1, { a: 'new' })
    assert.deepStrictEqual(serverData(), { a: 'new' })
    assert.deepStrictEqual(data(), { a: 'new' })
    assert.strictEqual(edit.hasDiff.value, false)
    // the load, the stale refetch, the one that replaces it
    assert.deepStrictEqual([sent('GET').length, sent('PATCH').length], [3, 1])
  })

  test.describe('keepLocalEdits', () => {
    test('keeps the keys edited since the last server state on a refetch of the same document', async () => {
      const { edit, url, data } = await load('d1', { a: 'a0', b: 'b0', c: 'c0', n: { x: 1 } }, { keepLocalEdits: true })
      docs.d2 = { a: 'other' }
      data().a = 'typed'
      data().n.x = 2
      delete data().c
      docs.d1.b = 'b1'
      docs.d1.c = 'c1'
      await edit.fetch.refresh()
      await nextTick()
      assert.deepStrictEqual(data(), { a: 'typed', b: 'b1', n: { x: 2 } })
      assert.strictEqual(edit.hasDiff.value, true)
      await edit.save.execute()
      assert.deepStrictEqual(docs.d1, { a: 'typed', b: 'b1', n: { x: 2 } })
      assert.strictEqual(edit.hasDiff.value, false)

      data().a = 'typed again'
      url.value = `${base}/d2`
      await until(() => edit.data.value?.a === 'other')
      assert.deepStrictEqual(data(), { a: 'other' })
    })

    test('takes the value normalized by the server from the refetch that follows a save', async () => {
      for (const mode of ['fetchAfterSave', '204']) {
        const { edit, data } = await load('d1', { a: 'old' }, { keepLocalEdits: true, fetchAfterSave: mode === 'fetchAfterSave' })
        if (mode === '204') respond = (doc, method) => method === 'PATCH' ? undefined : doc
        transform = doc => ({ ...doc, a: doc.a.trim() })
        data().a = 'new '
        await edit.save.execute()
        await nextTick()
        assert.deepStrictEqual(data(), { a: 'new' }, mode)
        assert.strictEqual(edit.hasDiff.value, false, mode)
      }
    })
  })

  test.describe('isEqual', () => {
    // what a form does on mount: an absent array becomes an empty one
    const isEqual = (a: unknown, b: unknown) => {
      const empty = (v: unknown) => v === undefined || v === null || (Array.isArray(v) && v.length === 0)
      return (empty(a) && empty(b)) || JSON.stringify(a) === JSON.stringify(b)
    }

    test('is used by every diff and by the patch alike', async () => {
      const { edit, data } = await load('d1', { b: 'b0', n: null }, { isEqual })
      const sub = setup(() => edit.createSubEdit(['a', 'b', 'n']))
      data().a = []
      data().n = []
      assert.strictEqual(sub.hasDiff.value, false)
      assert.strictEqual(sub.keyHasDiff('a'), false)
      assert.strictEqual(edit.hasDiff.value, false)
      data().b = 'b1'
      assert.strictEqual(edit.hasDiff.value, true)
      await sub.save.execute()
      assert.deepStrictEqual(sent('PATCH').map(r => r.body), [{ b: 'b1' }])
    })
  })

  test.describe('createSubEdit', () => {
    test('has its own diff and saves only its keys', async () => {
      const { edit, data } = await load('d1', { a: 'a0', b: 'b0', c: 'c0' })
      const sub = setup(() => edit.createSubEdit(['a', 'b']))
      assert.deepStrictEqual(sub.keys, ['a', 'b'])
      data().c = 'c1'
      assert.strictEqual(sub.hasDiff.value, false)
      await sub.save.execute()
      assert.strictEqual(sent('PATCH').length, 0)

      data().a = 'a1'
      assert.strictEqual(sub.hasDiff.value, true)
      assert.strictEqual(sub.keyHasDiff('a'), true)
      assert.strictEqual(sub.keyHasDiff('b'), false)
      await sub.save.execute()
      assert.deepStrictEqual(sent('PATCH').map(r => r.body), [{ a: 'a1' }])
      assert.strictEqual(sub.hasDiff.value, false)
      assert.deepStrictEqual(data(), { a: 'a1', b: 'b0', c: 'c1' })
      assert.strictEqual(edit.hasDiff.value, true)
    })

    test('keeps two saves in flight apart, whatever the order of their responses', async () => {
      const { edit, data, serverData } = await load('d1', { a: 'a0', b: 'b0' })
      const subA = setup(() => edit.createSubEdit(['a']))
      const subB = setup(() => edit.createSubEdit(['b']))
      data().a = 'a1'
      data().b = 'b1'
      const release = hold('PATCH')
      const savingA = subA.save.execute()
      await received('PATCH', 1)
      await subB.save.execute()
      release()
      await savingA
      assert.deepStrictEqual(serverData(), { a: 'a1', b: 'b1' })
      assert.deepStrictEqual(data(), { a: 'a1', b: 'b1' })
      assert.strictEqual(edit.hasDiff.value, false)
      assert.deepStrictEqual(sent('PATCH').map(r => r.body), [{ a: 'a1' }, { b: 'b1' }])
    })

    test('does not overwrite a key edited while its save travelled', async () => {
      const { edit, data, serverData } = await load('d1', { a: 'a0' })
      const sub = setup(() => edit.createSubEdit(['a']))
      data().a = 'a1'
      const release = hold('PATCH')
      const saving = sub.save.execute()
      await received('PATCH', 1)
      data().a = 'a12'
      release()
      await saving
      assert.strictEqual(serverData().a, 'a1')
      assert.strictEqual(data().a, 'a12')
      assert.strictEqual(sub.hasDiff.value, true)
    })

    test('sends a key deleted locally as null', async () => {
      const { edit, data } = await load('d1', { a: 'old', b: 'b0' })
      const sub = setup(() => edit.createSubEdit(['a']))
      delete data().a
      assert.strictEqual(sub.hasDiff.value, true)
      await sub.save.execute()
      assert.deepStrictEqual(sent('PATCH').map(r => r.body), [{ a: null }])
      assert.deepStrictEqual(docs.d1, { b: 'b0' })
      assert.deepStrictEqual(data(), { b: 'b0' })
      assert.strictEqual(sub.hasDiff.value, false)
      assert.strictEqual(edit.hasDiff.value, false)
    })

    test('ends up on the server state when a refetch lands during its save', async () => {
      for (const keepLocalEdits of [false, true]) {
        requests = []
        const { edit, data, serverData } = await load('d1', { a: 'old', b: 'b0' }, { keepLocalEdits })
        const sub = setup(() => edit.createSubEdit(['a']))
        data().a = 'new'
        const releaseGet = hold('GET')
        const refetch = edit.fetch.refresh()
        await received('GET', 2)
        const releasePatch = hold('PATCH')
        const saving = sub.save.execute()
        await received('PATCH', 1)
        releaseGet()
        await refetch
        await nextTick()
        releasePatch()
        await saving
        await nextTick()
        assert.deepStrictEqual(docs.d1, { a: 'new', b: 'b0' })
        assert.deepStrictEqual(serverData(), { a: 'new', b: 'b0' }, `keepLocalEdits=${keepLocalEdits}`)
        assert.deepStrictEqual(data(), { a: 'new', b: 'b0' }, `keepLocalEdits=${keepLocalEdits}`)
        assert.strictEqual(sub.hasDiff.value, false)
        assert.deepStrictEqual([sent('GET').length, sent('PATCH').length], [3, 1])
      }
    })

    test('ignores its response when the url changed while it travelled', async () => {
      const { edit, url, data, serverData } = await load('d1', { a: 'a1', b: 'b1' })
      docs.d2 = { a: 'a2', b: 'b2' }
      const sub = setup(() => edit.createSubEdit(['a']))
      data().a = 'a1 edited'
      const release = hold('PATCH')
      const saving = sub.save.execute()
      await received('PATCH', 1)
      url.value = `${base}/d2`
      await until(() => edit.data.value?.a === 'a2')
      release()
      await saving
      assert.deepStrictEqual(serverData(), { a: 'a2', b: 'b2' })
      assert.deepStrictEqual(data(), { a: 'a2', b: 'b2' })
    })

    test('cancel() restores its keys only, and removes a key the server does not have', async () => {
      const { edit, data } = await load('d1', { b: 'b0', c: 'c0' })
      const sub = setup(() => edit.createSubEdit(['a', 'b']))
      data().a = 'typed'
      data().b = 'b1'
      data().c = 'c1'
      sub.cancel()
      assert.deepStrictEqual(data(), { b: 'b0', c: 'c1' })
      assert.strictEqual(sub.hasDiff.value, false)
      data().c = 'c0'
      assert.strictEqual(edit.hasDiff.value, false)
    })
  })
})
