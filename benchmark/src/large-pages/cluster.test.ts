import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dockerRunArgs, coordUrl } from './cluster.ts'

test('coord node: no role, 1 GB heap, G1 settings', () => {
  const a = dockerRunArgs('7.17', 'coord').join(' ')
  assert.match(a, /ghcr\.io\/data-fair\/elasticsearch:7\.17\.28/)
  assert.match(a, /-Xms1g -Xmx1g/)
  assert.match(a, /G1ReservePercent=25/)
  assert.match(a, /node\.master=false/)
  assert.match(a, /node\.data=false/)
  assert.doesNotMatch(a, /node\.roles/)
  assert.match(a, /--name bench-lp-717-coord/)
  assert.match(a, /29271:9200/)
})

test('8.19 coord node: empty roles list', () => {
  const a = dockerRunArgs('8.19', 'coord').join(' ')
  assert.match(a, /node\.roles=\[\]/)
  assert.match(a, /29281:9200/)
})

test('data node: 8 GB heap by default, 8.19 image, no published port', () => {
  const a = dockerRunArgs('8.19', 'data').join(' ')
  assert.match(a, /elasticsearch:8\.19\.9/)
  assert.match(a, /-Xms8g -Xmx8g/)
  assert.match(a, /--name bench-lp-819-data/)
  assert.doesNotMatch(a, / -p /)
  assert.doesNotMatch(a, /single-node/)
})

test('data node heap is a parameter', () => {
  assert.match(dockerRunArgs('8.19', 'data', { dataHeap: '2g' }).join(' '), /-Xms2g -Xmx2g/)
})

test('coordUrl', () => {
  assert.equal(coordUrl('7.17'), 'http://localhost:29271')
  assert.equal(coordUrl('8.19'), 'http://localhost:29281')
})
