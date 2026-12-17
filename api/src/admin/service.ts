import mongo from '#mongo'
import * as findUtils from '../misc/utils/find.ts'
import { clean as cleanBaseApp } from '../base-applications/operations.ts'
import { notShelved } from '../bin/operations.ts'
import { HEAVY_GEOMETRY_VERTICES } from '../datasets/utils/geo-density.ts'

export async function listDatasetsWithEsWarnings (size = 1000, skip = 0) {
  const datasets = mongo.db.collection('datasets')
  const query: any = { esWarning: { $exists: true, $ne: null } }
  const resultsPromise = datasets
    .find(query)
    .skip(skip)
    .limit(size)
    .project({ _id: 0, id: 1, title: 1, owner: 1, esWarning: 1, status: 1 })
    .toArray()
  const [count, results] = await Promise.all([datasets.countDocuments(query), resultsPromise])
  return { count, results }
}

// REST datasets whose current index was built before `_bytes` was mapped (no `_esLineBytes`
// marker): single-line writes into it are refused (see docs/architecture/storage-accounting.md)
// until an operator reindexes it. File datasets rebuild a fresh index on every processing and
// virtual datasets have none, so only REST datasets can be stuck on a legacy index.
export async function listRestDatasetsWithoutLineBytes (size = 1000, skip = 0) {
  const datasets = mongo.db.collection('datasets')
  const query = { isRest: true, _esLineBytes: { $ne: true } }
  const resultsPromise = datasets
    .find(query)
    .sort({ updatedAt: -1 })
    .skip(skip)
    .limit(size)
    .project({ _id: 0, id: 1, title: 1, owner: 1, status: 1, count: 1, updatedAt: 1, dataUpdatedAt: 1 })
    .toArray()
  const [count, results] = await Promise.all([datasets.countDocuments(query), resultsPromise])
  return { count, results }
}

// Datasets whose tiles prepared at index time are still in the legacy layout (no
// `_indexShape.vtPreparedByKey`, see datasets/utils/prepared-tiles.ts): their tiles are read with a
// script, at more than twice the cost, until a full indexing rebuilds the index. Nothing is broken, so
// nothing forces the reindex. A virtual dataset has no index of its own: it follows its children.
export async function listDatasetsWithLegacyPreparedTiles (size = 1000, skip = 0) {
  const datasets = mongo.db.collection('datasets')
  const query = {
    isVirtual: { $ne: true },
    '_indexShape.vtPreparedByKey': { $ne: true },
    schema: { $elemMatch: { key: '_geoshape', 'x-capabilities.vtPrepare': true } }
  }
  const resultsPromise = datasets
    .find(query)
    .sort({ count: -1 })
    .skip(skip)
    .limit(size)
    .project({ _id: 0, id: 1, title: 1, owner: 1, status: 1, count: 1, updatedAt: 1, dataUpdatedAt: 1 })
    .toArray()
  const [count, results] = await Promise.all([datasets.countDocuments(query), resultsPromise])
  return { count, results }
}

// The geographic density of the datasets (docs/architecture/map-tiles.md, "Density and prepared tiles"):
// - candidates: a geometry column without prepared tiles, and either tiles served sampled at zoom <= 10
//   (the zooms prepared tiles cover) or heavy geometries (whole geometries read by every tile), ranked
//   by the sampled tiles, then by the vertices;
// - notPreparable: tiles served sampled that prepared tiles would not fill: lat/lon points (no geometry
//   column to prepare), or saturation above zoom 10 only;
// - pending: the datasets the backfill drain has not computed yet.
const geometryColumn = { $elemMatch: { 'x-refersTo': 'https://purl.org/geojson/vocab#geometry' } }
const preparedTiles = { $elemMatch: { key: '_geoshape', 'x-capabilities.vtPrepare': true } }
export async function listGeoDensity (size = 100) {
  const datasets = mongo.db.collection('datasets')
  const project = {
    _id: 0,
    id: 1,
    title: 1,
    owner: 1,
    count: 1,
    geoDensity: '$_geoDensity',
    geoVertices: '$_geoVertices',
    // tells the two reasons of notPreparable apart: lat/lon points, or a geometry dense at zoom 12 only
    hasGeometry: { $in: ['https://purl.org/geojson/vocab#geometry', { $ifNull: ['$schema.x-refersTo', []] }] }
  }
  const candidatesQuery = {
    ...notShelved,
    $or: [{ '_geoDensity.rank': { $gte: 1 } }, { '_geoVertices.avg': { $gte: HEAVY_GEOMETRY_VERTICES } }],
    $and: [{ schema: geometryColumn }, { schema: { $not: preparedTiles } }]
  }
  const notPreparableQuery = {
    ...notShelved,
    '_geoDensity.rankAll': { $gte: 1 },
    $or: [{ schema: { $not: geometryColumn } }, { '_geoDensity.rank': { $lt: 1 } }]
  }
  const list = async (query: any, sort: Record<string, -1>) => {
    const [count, results] = await Promise.all([
      datasets.countDocuments(query),
      datasets.find(query).sort(sort).limit(size).project(project).toArray()
    ])
    return { count, results }
  }
  const [candidates, notPreparable, pending] = await Promise.all([
    list(candidatesQuery, { '_geoDensity.rank': -1, '_geoVertices.avg': -1 }),
    list(notPreparableQuery, { '_geoDensity.rankAll': -1 }),
    datasets.countDocuments({ _needsGeoDensity: true })
  ])
  return { candidates, notPreparable, pending, heavyVertices: HEAVY_GEOMETRY_VERTICES }
}

export async function findDatasetsErrors (reqQuery: Record<string, any>) {
  const datasets = mongo.db.collection('datasets')
  // A compromised dataset deliberately keeps its real status ('finalized' — see
  // datasets/service.ts), so a raw status match cannot see one: this is the same OR the
  // user-facing error listing applies, so the operator view and the owner view agree on what
  // counts as broken.
  const query = {
    ...notShelved,
    $or: [
      { status: 'error' },
      { 'integrity.lastCheck.status': 'breach' },
      { 'integrity.lastCheck.trail.status': 'altered' }
    ]
  }
  const [skip, size] = findUtils.pagination(reqQuery)

  const aggregatePromise = datasets.aggregate([
    { $match: query },
    { $project: { _id: 0, id: 1, title: 1, description: 1, updatedAt: 1, owner: 1, status: 1, integrity: 1 } },
    { $sort: { updatedAt: -1 } },
    { $skip: skip },
    { $limit: size },
    { $lookup: { from: 'journals', localField: 'id', foreignField: 'id', as: 'journal' } },
    // preserve: an integrity-flagged dataset must not drop out of the operator view just because
    // it has no journal document, and its last journal event is not what put it here anyway
    { $unwind: { path: '$journal', preserveNullAndEmptyArrays: true } },
    { $match: { $or: [{ 'journal.type': 'dataset' }, { journal: null }] } },
    {
      $addFields: {
        event: { $arrayElemAt: [{ $ifNull: ['$journal.events', []] }, -1] },
        // what actually flagged it, when it was not the pipeline status — the last journal event
        // would otherwise describe an unrelated (successful) run
        integrityIssue: {
          $switch: {
            branches: [
              { case: { $eq: ['$integrity.lastCheck.status', 'breach'] }, then: 'breach' },
              { case: { $eq: ['$integrity.lastCheck.trail.status', 'altered'] }, then: 'trail-altered' }
            ],
            default: null
          }
        },
        integrityCheckedAt: '$integrity.lastCheck.date'
      }
    },
    { $project: { id: 1, title: 1, description: 1, updatedAt: 1, owner: 1, status: 1, event: 1, integrityIssue: 1, integrityCheckedAt: 1 } }
  ]).toArray()

  const [count, results] = await Promise.all([datasets.countDocuments(query), aggregatePromise])
  return { count, results }
}

export async function findDatasetsEsWarnings (reqQuery: Record<string, any>) {
  const [skip, size] = findUtils.pagination(reqQuery)
  return listDatasetsWithEsWarnings(size, skip)
}

export async function findApplicationsErrors (reqQuery: Record<string, any>) {
  const applications = mongo.db.collection('applications')
  const query = { errorMessage: { $exists: true }, ...notShelved }
  const [skip, size] = findUtils.pagination(reqQuery)
  const resultsPromise = applications
    .find(query)
    .skip(skip)
    .limit(size)
    .project({ _id: 0, id: 1, title: 1, description: 1, updatedAt: 1, owner: 1, errorMessage: 1, status: 1 })
    .toArray()
  const [count, results] = await Promise.all([applications.countDocuments(query), resultsPromise])
  return { count, results }
}

export async function findApplicationsDraftErrors (reqQuery: Record<string, any>) {
  const applications = mongo.db.collection('applications')
  const query = { errorMessageDraft: { $exists: true }, ...notShelved }
  const [skip, size] = findUtils.pagination(reqQuery)
  const resultsPromise = applications
    .find(query)
    .skip(skip)
    .limit(size)
    .project({ _id: 0, id: 1, title: 1, description: 1, updatedAt: 1, owner: 1, errorMessageDraft: 1, status: 1 })
    .toArray()
  const [count, results] = await Promise.all([applications.countDocuments(query), resultsPromise])
  return { count, results }
}

export async function findOwners (reqQuery: Record<string, any>) {
  const limits = mongo.db.collection('limits')
  const [skip, size] = findUtils.pagination(reqQuery)
  const query: any = {}
  if (reqQuery.q) query.$text = { $search: reqQuery.q }

  const agg = [{
    $match: query
  }, {
    $sort: { name: 1 }
  }, {
    $skip: skip
  }, {
    $limit: size
  }, {
    // imperfect.. we should do a lookup on both owner.id and owner.type
    $lookup: {
      from: 'datasets',
      localField: 'id',
      foreignField: 'owner.id',
      as: 'datasets'
    }
  }, {
    // imperfect.. we should do a lookup on both owner.id and owner.type
    $lookup: {
      from: 'applications',
      localField: 'id',
      foreignField: 'owner.id',
      as: 'applications'
    }
  }, {
    $project: {
      id: 1,
      type: 1,
      name: 1,
      nbDatasets: { $size: '$datasets' },
      nbApplications: { $size: '$applications' },
      consumption: 1,
      storage: 1
    }
  }]

  const aggPromise = limits.aggregate(agg).toArray()
  const [count, results] = await Promise.all([limits.countDocuments(query), aggPromise])
  return { count, results }
}

export async function findBaseApplications (reqQuery: Record<string, any>, publicBaseUrl: string) {
  const baseApps = mongo.db.collection('base-applications')
  const [skip, size] = findUtils.pagination(reqQuery)
  const query: any = {}
  if (reqQuery.public) query.public = true
  if (reqQuery.q) query.$text = { $search: reqQuery.q }

  const agg = [{
    $match: query
  }, {
    $sort: { public: -1 }
  }, {
    $skip: skip
  }, {
    $limit: size
  }, {
    $lookup: {
      from: 'applications',
      localField: 'url',
      foreignField: 'url',
      as: 'applications'
    }
  }, {
    $project: {
      id: 1,
      title: 1,
      applicationName: 1,
      version: 1,
      description: 1,
      category: 1,
      meta: 1,
      url: 1,
      image: 1,
      deprecated: 1,
      public: 1,
      privateAccess: 1,
      nbApplications: { $size: '$applications' },
      servicesFilters: 1,
      datasetsFilters: 1
    }
  }]

  const aggPromise = baseApps.aggregate(agg).toArray()
  const [count, results] = await Promise.all([baseApps.countDocuments(query), aggPromise])
  for (const result of results) {
    cleanBaseApp(publicBaseUrl, result, reqQuery.thumbnail)
    result.privateAccess = result.privateAccess || []
  }
  return { count, results }
}
