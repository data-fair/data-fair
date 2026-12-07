// The production xlsx worker (threads/results2sheet.js), wrapped to measure one page in its own thread:
// wall time, the thread's CPU, the time inside XLSX.write (the zip deflate) and the GC events by kind.
import Module from 'node:module'
import { PerformanceObserver, constants } from 'node:perf_hooks'
import results2sheet from '../../../api/src/datasets/threads/results2sheet.js'

const require = Module.createRequire(new URL('../../../api/src/datasets/threads/results2sheet.js', import.meta.url))
const XLSX = require('@e965/xlsx')
let writeMs = 0
const write = XLSX.write
XLSX.write = (...args: any[]) => { const t0 = performance.now(); try { return write(...args) } finally { writeMs += performance.now() - t0 } }

const kinds: Record<number, string> = {
  [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
  [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
  [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb'
}
type GcStat = { count: number, ms: number, inWrite: number }
let gc: Record<string, GcStat> = {}
let inWrite = false
new PerformanceObserver(list => {
  for (const e of list.getEntries() as any[]) {
    const kind = kinds[e.detail?.kind ?? e.kind] ?? 'other'
    const s = (gc[kind] ??= { count: 0, ms: 0, inWrite: 0 })
    s.count++; s.ms += e.duration
    if (inWrite) s.inWrite++
  }
}).observe({ entryTypes: ['gc'] })

export default async (params: any) => {
  gc = {}; writeMs = 0
  const labels = new Proxy({}, { get: (_t, key) => String(key) })
  const cpu0 = process.threadCpuUsage()
  const t0 = performance.now()
  // GC entries arrive asynchronously: XLSX.write's own window is approximated by flagging inside it
  const origWrite = XLSX.write
  XLSX.write = (...args: any[]) => { inWrite = true; try { return origWrite(...args) } finally { inWrite = false } }
  const res = results2sheet({ ...params, labels })
  XLSX.write = origWrite
  const ms = performance.now() - t0
  const cpu = process.threadCpuUsage(cpu0)
  await new Promise(resolve => setTimeout(resolve, 50)) // let the gc entries of the page arrive
  return { ms, cpuMs: (cpu.user + cpu.system) / 1000, writeMs, gc, sheetBytes: res.sheet.length, heapMb: process.memoryUsage().heapUsed / 1048576 }
}
