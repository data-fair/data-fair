// Mapbox Vector Tile encoders, one layer, MVT version 2, with the bytes vt-pbf gave for the same input
// (but for the id of the prepared features, see writeStoredFeature):
// - encodeTile: a tile of geojson-vt, read as stored (getTileRaw: flat typed coordinate arrays), where vt-pbf
//   goes through nested coordinate pairs, one Point object per vertex and one string built per property value;
// - encodePreparedTile: the geometries stored with each line at index time (`_vt`), put back together with
//   the properties of the lines, without decoding the geometries.
import Pbf from 'pbf'
import type { RawFeature, RawTile } from 'geojson-vt'

// geojson-vt's type of a single point, stored as x/y instead of a coordinates array
const SINGLE_POINT = 4

type Layer = { name: string, extent: number, writeFeatures: (ctx: Context, pbf: Pbf) => void }
type Context = {
  // the feature being written: its properties, then either a feature of geojson-vt or a stored geometry
  tags: Record<string, unknown> | null | undefined
  feature: RawFeature | null
  stored: StoredGeometry | null
  keys: string[]
  values: any[]
  keyIndexes: Map<string, number>
  // one table per type: the string '1' and the number 1 are distinct values
  strings: Map<string, number>
  numbers: Map<number, number>
  objects: Map<string, number>
  trueIndex: number
  falseIndex: number
}

export const encodeTile = (tile: RawTile | null, name = 'results', extent = 4096): Uint8Array => {
  const pbf = new Pbf()
  if (tile) {
    const features = tile.features
    pbf.writeMessage(3, writeLayer, {
      name,
      extent,
      writeFeatures: (ctx, pbf) => {
        for (const feature of features) {
          ctx.feature = feature
          ctx.tags = feature.tags
          pbf.writeMessage(2, writeFeature, ctx)
        }
      }
    })
  }
  return pbf.finish()
}

type PreparedFeature = { properties: Record<string, any> }
// a geometry in the bytes of the tile stored with a line
type StoredGeometry = { reader: Pbf, type: number, start: number, end: number, out: Pbf, ctx: Context }

// Each feature holds in properties._vt the tile of its own geometry (base64, as written by encodeTile at
// index time), or nothing when it does not cross the tile. It is released as soon as it is read.
export const encodePreparedTile = (geojson: { features: PreparedFeature[] }, name = 'results', extent = 4096): Uint8Array => {
  const pbf = new Pbf()
  pbf.writeMessage(3, writeLayer, {
    name,
    extent,
    writeFeatures: (ctx, pbf) => {
      for (const feature of geojson.features) {
        const properties = feature.properties
        if (!properties._vt) continue
        const reader = new Pbf(Buffer.from(properties._vt, 'base64'))
        // not `delete`: it would turn the properties into a slow dictionary. A null value is not written
        properties._vt = null
        ctx.tags = properties
        ctx.stored = { reader, type: 0, start: 0, end: 0, out: pbf, ctx }
        reader.readFields(readStoredTile, ctx.stored)
      }
    }
  })
  return pbf.finish()
}

function readStoredTile (tag: number, stored: StoredGeometry, reader: Pbf) {
  if (tag === 3) reader.readMessage(readStoredLayer, stored)
}

// a feature of the stored tile: its type and the position of its geometry, the rest is skipped
function readStoredLayer (tag: number, stored: StoredGeometry, reader: Pbf) {
  if (tag !== 2) return
  const end = reader.readVarint() + reader.pos
  stored.type = 0
  stored.start = stored.end = reader.pos
  while (reader.pos < end) {
    const val = reader.readVarint()
    const field = val >> 3
    if (field === 3) stored.type = reader.readVarint()
    else if (field === 4) {
      const length = reader.readVarint()
      stored.start = reader.pos
      stored.end = reader.pos + length
      reader.pos = stored.end
    } else reader.skip(val)
  }
  stored.out.writeMessage(2, writeStoredFeature, stored.ctx)
}

function writeStoredFeature (ctx: Context, pbf: Pbf) {
  const stored = ctx.stored as StoredGeometry
  // no id: an id is a number in a vector tile and the identifier of a line is a string, read in the _id
  // property (as in encodeTile, where geojson-vt keeps the id of a feature only when it is a number)
  pbf.writeMessage(2, writeProperties, ctx)
  pbf.writeVarintField(3, stored.type)
  // lines and polygons: the commands are those to write, copied as they are
  if (stored.type !== 1) pbf.writeBytesField(4, stored.reader.buf.subarray(stored.start, stored.end))
  else pbf.writeMessage(4, writeStoredPoints, stored)
}

// points are stored under one MoveTo command, and written with one MoveTo for each point
function writeStoredPoints (stored: StoredGeometry, pbf: Pbf) {
  const reader = stored.reader
  reader.pos = stored.start
  let command = 1
  let count = 0
  while (reader.pos < stored.end) {
    if (count <= 0) {
      const commandCount = reader.readVarint()
      command = commandCount & 0x7
      count = commandCount >> 3
      continue
    }
    count--
    if (command === 7) continue
    pbf.writeVarint(9)
    pbf.writeSVarint(reader.readSVarint())
    pbf.writeSVarint(reader.readSVarint())
  }
  reader.pos = stored.end
}

const zigzag = (n: number) => (n << 1) ^ (n >> 31)

function writeLayer (layer: Layer, pbf: Pbf) {
  pbf.writeVarintField(15, 2)
  pbf.writeStringField(1, layer.name)
  pbf.writeVarintField(5, layer.extent)
  const ctx: Context = {
    tags: null,
    feature: null,
    stored: null,
    keys: [],
    values: [],
    keyIndexes: new Map(),
    strings: new Map(),
    numbers: new Map(),
    objects: new Map(),
    trueIndex: -1,
    falseIndex: -1
  }
  layer.writeFeatures(ctx, pbf)
  for (const key of ctx.keys) pbf.writeStringField(3, key)
  for (const value of ctx.values) pbf.writeMessage(4, writeValue, value)
}

function writeFeature (ctx: Context, pbf: Pbf) {
  const feature = ctx.feature as RawFeature
  if (typeof feature.id === 'number') pbf.writeVarintField(1, feature.id)
  pbf.writeMessage(2, writeProperties, ctx)
  pbf.writeVarintField(3, feature.type === SINGLE_POINT ? 1 : feature.type)
  pbf.writeMessage(4, writeGeometry, feature)
}

function writeProperties (ctx: Context, pbf: Pbf) {
  const tags = ctx.tags
  const { keys, values, keyIndexes } = ctx
  for (const key in tags) {
    let value: any = tags[key]
    if (value === null) continue

    let keyIndex = keyIndexes.get(key)
    if (keyIndex === undefined) {
      keyIndex = keys.push(key) - 1
      keyIndexes.set(key, keyIndex)
    }
    pbf.writeVarint(keyIndex)

    const type = typeof value
    let valueIndex: number | undefined
    if (type === 'boolean') {
      valueIndex = value ? ctx.trueIndex : ctx.falseIndex
      if (valueIndex === -1) {
        valueIndex = values.push(value) - 1
        if (value) ctx.trueIndex = valueIndex
        else ctx.falseIndex = valueIndex
      }
    } else {
      let indexes: Map<any, number>
      if (type === 'string') indexes = ctx.strings
      else if (type === 'number') indexes = ctx.numbers
      else {
        // arrays and objects are written as their JSON string
        indexes = ctx.objects
        value = JSON.stringify(value)
      }
      valueIndex = indexes.get(value)
      if (valueIndex === undefined) {
        valueIndex = values.push(value) - 1
        indexes.set(value, valueIndex)
      }
    }
    pbf.writeVarint(valueIndex)
  }
}

// commands: MoveTo = 1, LineTo = 2, ClosePath = 7, each as (count << 3) + command
function writeGeometry (feature: RawFeature, pbf: Pbf) {
  if (feature.type === SINGLE_POINT) {
    pbf.writeVarint(9)
    pbf.writeVarint(zigzag(feature.x))
    pbf.writeVarint(zigzag(feature.y))
    return
  }
  let x = 0
  let y = 0
  if (feature.type === 1) {
    const flat = feature.geometry
    pbf.writeVarint(((flat.length >> 1) << 3) + 1)
    for (let i = 0; i < flat.length; i += 2) {
      pbf.writeVarint(zigzag(flat[i] - x))
      pbf.writeVarint(zigzag(flat[i + 1] - y))
      x = flat[i]
      y = flat[i + 1]
    }
    return
  }
  const type = feature.type
  for (const flat of feature.geometry) {
    // a ring is stored closed: its last point is replaced by ClosePath
    const count = type === 3 ? (flat.length >> 1) - 1 : flat.length >> 1
    pbf.writeVarint(9)
    for (let i = 0; i < count; i++) {
      if (i === 1) pbf.writeVarint(((count - 1) << 3) + 2)
      const px = flat[2 * i]
      const py = flat[2 * i + 1]
      pbf.writeVarint(zigzag(px - x))
      pbf.writeVarint(zigzag(py - y))
      x = px
      y = py
    }
    if (type === 3) pbf.writeVarint(15)
  }
}

function writeValue (value: any, pbf: Pbf) {
  const type = typeof value
  if (type === 'string') pbf.writeStringField(1, value)
  else if (type === 'boolean') pbf.writeBooleanField(7, value)
  else if (type === 'number') {
    if (value % 1 !== 0) pbf.writeDoubleField(3, value)
    else if (value < 0) pbf.writeSVarintField(6, value)
    else pbf.writeVarintField(5, value)
  }
}
