import { test } from '@playwright/test'
import assert from 'node:assert/strict'
import proj4 from 'proj4'
import { getProjection, getProj4, findProjection, searchProjections, getRegistryVersion, assertDefaultProjections } from '../../../api/src/projections/registry.ts'

// the six definitions data-fair shipped before the generated registry, copied verbatim
const oldDefinitions = [
  { code: 'EPSG:27572', proj4: '+proj=lcc +lat_1=46.8 +lat_0=46.8 +lon_0=0 +k_0=0.99987742 +x_0=600000 +y_0=2200000 +a=6378249.2 +b=6356515 +towgs84=-168,-60,320,0,0,0,0 +pm=paris +units=m +no_defs ' },
  { code: 'EPSG:2154', proj4: '+proj=lcc +lat_1=49 +lat_2=44 +lat_0=46.5 +lon_0=3 +x_0=700000 +y_0=6600000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs ' },
  { code: 'EPSG:5490', proj4: '+proj=utm +zone=20 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs +type=crs' },
  { code: 'EPSG:3857', proj4: '+proj=merc +a=6378137 +b=6378137 +lat_ts=0.0 +lon_0=0.0 +x_0=0.0 +y_0=0 +k=1.0 +units=m +nadgrids=@null +wktext  +no_defs' },
  { code: 'EPSG:4326', proj4: '+proj=longlat +datum=WGS84 +no_defs +type=crs' },
  { code: 'EPSG:32620', proj4: '+proj=utm +zone=20 +datum=WGS84 +units=m +no_defs +type=crs' }
]

const samplePoints: Record<string, [number, number][]> = {
  'EPSG:27572': [[610336, 2132685], [200000, 2400000], [950000, 1850000]],
  'EPSG:2154': [[652000, 6862000], [350000, 6700000], [1000000, 6300000]],
  'EPSG:5490': [[700000, 1600000], [650000, 1780000], [720000, 1620000]],
  'EPSG:3857': [[400000, 5900000], [-500000, 6000000], [800000, 5300000]],
  'EPSG:4326': [[2.35, 48.85], [-61.5, 16.2], [55.5, -21.1]],
  'EPSG:32620': [[700000, 1600000], [650000, 1780000], [720000, 1620000]]
}

const defaultCodes = [
  'EPSG:27572', 'EPSG:2154', 'EPSG:5490', 'EPSG:3857', 'EPSG:4326', 'EPSG:32620',
  'EPSG:3942', 'EPSG:3943', 'EPSG:3944', 'EPSG:3945', 'EPSG:3946', 'EPSG:3947', 'EPSG:3948',
  'EPSG:3949', 'EPSG:3950', 'EPSG:2972', 'EPSG:2975', 'EPSG:4471'
]

const assertClose = (actual: number[], expected: number[], tolerance: number, message: string) => {
  for (let i = 0; i < 2; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= tolerance, `${message}: ${actual} vs ${expected}`)
  }
}

test.describe('projections registry', () => {
  test('old definitions parity', () => {
    for (const old of oldDefinitions) {
      const projection = getProjection(old.code)
      assert.ok(projection, `${old.code} missing`)
      const definition = getProj4(old.code)
      assert.ok(definition, `${old.code} has no proj4 definition`)
      for (const point of samplePoints[old.code]) {
        const expected = proj4(old.proj4, 'WGS84', point)
        const actual = proj4(definition, 'WGS84', point)
        assertClose(actual, expected, 1e-7, `${old.code} ${point}`)
      }
    }
  })

  test('EPSG:3943 known point', () => {
    const definition = getProj4('EPSG:3943')
    assert.ok(definition)
    const actual = proj4(definition, 'WGS84', [1771050.416, 2267026.799])
    assertClose(actual, [3.88, 43.6], 1e-6, 'EPSG:3943')
  })

  test('excluded', () => {
    assert.equal(getProjection('EPSG:27700'), undefined)
    assert.equal(getProj4('EPSG:27700'), undefined)
    assert.ok(getProjection('EPSG:3857'))
    // its +towgs84 is PROJ's 11 m Helmert, not the 1.2 m default operation
    assert.equal(getProjection('EPSG:22992'), undefined)
    // its +towgs84 is PROJ's 3 m Helmert, the default operation needs a grid
    assert.ok(getProjection('EPSG:31467'))
  })

  test('every default code exists', () => {
    for (const code of defaultCodes) {
      assert.ok(getProjection(code), `${code} missing`)
    }
  })

  test('findProjection forms', () => {
    assert.equal(findProjection('EPSG:27572')?.code, 'EPSG:27572')
    assert.equal(findProjection('urn:ogc:def:crs:EPSG::27572')?.code, 'EPSG:27572')
    assert.equal(findProjection('urn:ogc:def:crs:EPSG:6.6:27572')?.code, 'EPSG:27572')
    assert.equal(findProjection('http://www.opengis.net/def/crs/EPSG/0/27572')?.code, 'EPSG:27572')
    assert.equal(findProjection('urn:ogc:def:crs:OGC:1.3:CRS84')?.code, 'EPSG:4326')
    assert.equal(findProjection('OGC:1.3:CRS84')?.code, 'EPSG:4326')
    assert.equal(findProjection('EPSG:999999'), undefined)
  })

  test('search', () => {
    assert.equal(searchProjections('3943', 20)[0].code, 'EPSG:3943')
    assert.equal(searchProjections('lambert', 5).length, 5)
    assert.deepEqual(searchProjections('zzzz-none', 20), [])
  })

  test('registry version', () => {
    assert.match(getRegistryVersion(), /^v?\d+\.\d+/)
  })

  test('the index and the conversion parameters list the same codes', () => {
    assert.deepEqual(searchProjections('', 100000).map(p => p.code).filter(code => !getProj4(code)), [])
    assert.deepEqual(getProjection('EPSG:2154'), { code: 'EPSG:2154', title: getProjection('EPSG:2154')?.title })
  })

  test('assertDefaultProjections', () => {
    assert.doesNotThrow(() => assertDefaultProjections(['EPSG:2154']))
    assert.throws(() => assertDefaultProjections(['EPSG:2154', 'EPSG:999999']), /EPSG:999999/)
  })
})
