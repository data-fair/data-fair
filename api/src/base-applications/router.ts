import config from '#config'
import mongo from '#mongo'
import express from 'express'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import * as i18nUtils from '../../i18n/utils.ts'
import * as findUtils from '../misc/utils/find.ts'
import { clean, datasetsNeeds, slotRequirements } from './operations.ts'
import * as cacheHeaders from '../misc/utils/cache-headers.ts'
import { getThumbnail } from '../misc/utils/thumbnails.ts'
import { reqAdminMode, reqUser, reqUserAuthenticated, reqSession, allowAnyScope } from '@data-fair/lib-express'
import type { BaseAppWithContext, Request } from '#types'
import { initBaseApp, syncBaseApp } from './service.ts'
import { reqPublicBaseUrl } from '../misc/utils/public-base-url.ts'
import { notShelved } from '../bin/operations.ts'
import { reqPublicationSite } from '../misc/utils/publication-sites.ts'
import { siteSettings } from '../applications/user-visualisations.ts'
export { init } from './service.ts'

export const router = express.Router()

router.post('', async (req, res) => {
  reqAdminMode(req)
  if (!req.body.url || Object.keys(req.body).length !== 1) {
    res.status(400).type('text/plain').send(req.__('Initializing a base application only accepts the "url" part.'))
    return
  }
  const baseApp = config.applications.find(a => a.url === req.body.url) || req.body
  const fullBaseApp = await initBaseApp(baseApp, req.getLocale())
  await syncBaseApp(fullBaseApp)
  res.send(fullBaseApp)
})

router.patch('/:id', async (req, res) => {
  reqAdminMode(req)
  const patch = req.body
  const storedBaseApp = await mongo.baseApplications
    .findOneAndUpdate({ id: req.params.id }, { $set: patch }, { returnDocument: 'after' })
  if (!storedBaseApp) {
    res.status(404).send()
    return
  }
  await syncBaseApp(storedBaseApp)
  res.send(storedBaseApp)
})

const getQuery = (req, showAll = false) => {
  const query: any = { $and: [{ deprecated: { $ne: true } }] }
  const accessFilter: any[] = []

  accessFilter.push({ public: true })
  // Private access to applications is managed in a similar way as owner filter for
  // other resources (datasets, etc)
  // You can use ?privateAccess=user:alban,organization:koumoul
  const privateAccess: any[] = []
  if (req.query.privateAccess) {
    const user = reqUserAuthenticated(req)
    for (const p of req.query.privateAccess.split(',')) {
      const [type, id] = p.split(':')
      if (!user.adminMode) {
        if (type === 'user' && id !== user.id) throw httpError(403)
        if (type === 'organization' && !user.organizations.find(o => o.id === id)) throw httpError(403)
      }
      privateAccess.push({ type, id })
      accessFilter.push({ privateAccess: { $elemMatch: { type, id } } })
    }
  }
  if (!showAll) {
    query.$and.push({ $or: accessFilter })
  }
  return { query, privateAccess }
}

// Get the list. Non admin users can only see the public and non deprecated ones.
// allowAnyScope on the read routes: the catalog of base applications is read for identity only
router.get('', allowAnyScope, cacheHeaders.noCache, async (_req, res) => {
  const req = _req as Request
  const sessionState = reqSession(req)
  const { query, privateAccess } = getQuery(req)
  if (req.query.applicationName) query.$and.push({ $or: [{ applicationName: req.query.applicationName }, { 'meta.application-name': req.query.applicationName }] })
  if (req.query.q) query.$and.push({ $text: { $search: req.query.q } })
  // the base applications a portal offers to its users for their own visualisations
  if (req.query.userVisualisations === 'true') {
    const settings = siteSettings(reqPublicationSite(req))
    if (!settings?.enabled) throw httpError(403, 'user visualisations are not enabled on this portal')
    query.$and.push({ public: true })
    if (settings.baseApplications?.length) query.$and.push({ url: { $in: settings.baseApplications } })
  }

  const [skip, size] = findUtils.pagination(req.query)
  const baseApplications = mongo.baseApplications
  const findPromise = baseApplications
    .find(query)
    .collation({ locale: 'en' })
    .sort({ title: 1 }).limit(size).skip(skip)
    .toArray()
  const countPromise = baseApplications.countDocuments(query)
  const [results, count] = await Promise.all([findPromise, countPromise])
  // what the datasets of each must hold, said once for any reader (the dataset param below checks it against the account's)
  const needsVocabulary = i18nUtils.vocabulary[req.getLocale() as keyof typeof i18nUtils.vocabulary]
  const translate = (key: string, params?: Record<string, string>) => params ? req.__(key, params) : req.__(key)
  for (const result of results) {
    clean(reqPublicBaseUrl(req), result, req.query.thumbnail, req.query.html === 'true')
    ;(result as typeof result & { needs?: string }).needs = datasetsNeeds(result.datasetsFilters, translate, concept => needsVocabulary[concept]?.title ?? concept)
    // keep only the private access that concerns the current request
    result.privateAccess = (result.privateAccess || []).filter(p => privateAccess.find(p2 => p2.type === p.type && p2.id === p.id))
  }

  // optionally complete informations based on a dataset to guide user in selecting suitable application
  if (req.query.dataset) {
    const account = sessionState.account
    if (!account) throw httpError(403, 'dataset parameter requires authentication')
    let datasetBBox, datasetVocabulary, datasetTypes, datasetId, datasetCount
    const vocabulary = i18nUtils.vocabulary[req.getLocale()]
    if (req.query.dataset === 'any') {
      // match constraints against all datasets of current account
      const filter = { 'owner.type': account.type, 'owner.id': account.id, ...notShelved }
      datasetCount = await mongo.datasets.countDocuments(filter)
      datasetBBox = !!(await mongo.datasets.countDocuments({ $and: [{ bbox: { $exists: true } }, filter] }))
      const facet = {
        types: [{ $match: { 'schema.x-calculated': { $ne: true } } }, { $group: { _id: { type: '$schema.type' } } }],
        concepts: [{ $group: { _id: { concept: '$schema.x-refersTo' } } }]
      }
      const facetResults = await mongo.datasets.aggregate([
        { $match: filter },
        { $project: { 'schema.type': 1, 'schema.x-refersTo': 1, 'schema.x-calculated': 1 } },
        { $unwind: '$schema' },
        { $facet: facet }]).toArray()

      datasetTypes = facetResults[0]?.types.map(t => t._id.type) ?? []
      datasetVocabulary = facetResults[0]?.concepts.map(t => t._id.concept).filter(c => !!c) ?? []
    } else {
      // match constraints against a specific dataset
      datasetCount = 1
      datasetId = req.query.dataset
      const dataset = await mongo.datasets.findOne({ id: datasetId, 'owner.type': account.type, 'owner.id': account.id, ...notShelved })
      if (!dataset) {
        res.status(404).send(req.__('errors.missingDataset', { id: datasetId }))
        return
      }
      datasetTypes = (dataset.schema || []).filter(field => !field['x-calculated']).map(field => field.type)
      datasetVocabulary = (dataset.schema || []).map(field => field['x-refersTo']).filter(c => !!c)
      datasetBBox = !!dataset.bbox
    }
    for (const _application of results) {
      const application = _application as unknown as BaseAppWithContext
      application.disabled = []
      application.category = application.category || 'autre'
      if (datasetId && (!application.datasetsFilters || !application.datasetsFilters.length)) {
        application.disabled.push(req.__('appRequire.noDataset'))
      } else {
        const requirements: string[] = []
        if (application.datasetsFilters && application.datasetsFilters.length && !datasetCount) {
          requirements.push(req.__('appRequire.aDataset'))
        } else {
          const available = { bbox: !!datasetBBox, concepts: datasetVocabulary ?? [], types: datasetTypes ?? [] }
          for (const filter of application.datasetsFilters || []) {
            requirements.push(...slotRequirements(filter, translate, concept => vocabulary[concept]?.title ?? concept, available))
          }
        }
        if (requirements.length) {
          application.disabled.push(`${req.__('appRequire.requires')}${requirements.join(req.__('appRequire.requiresJoin'))}.`)
        }
      }
    }
  }

  // an agent searching a kind of chart in its own words ("courbe") finds nothing and concludes no model exists
  // (plain English, as the data endpoints' meta.hints)
  if (req.query.q && count === 0) {
    res.send({ count, results, hints: ['q matched no base application: it searches whole words of their titles, descriptions and application names. List them without q (there are few) and read their descriptions.'] })
    return
  }
  res.send({ count, results })
})

router.get('/:id/icon', allowAnyScope, async (req, res, next) => {
  const user = reqUser(req)
  const { query } = getQuery(req, !!(user?.adminMode))
  query.$and.push({ id: req.params.id })
  const baseApp = await mongo.baseApplications.findOne(query, { projection: { url: 1 } })
  if (!baseApp) {
    res.status(404).send()
    return
  }
  const iconUrl = baseApp.url.replace(/\/$/, '') + '/icon.png'
  await getThumbnail(req, res, iconUrl)
})
router.get('/:id/thumbnail', allowAnyScope, async (req, res, next) => {
  const user = reqUser(req)
  const { query } = getQuery(req, !!(user?.adminMode))
  query.$and.push({ id: req.params.id })
  const baseApp = await mongo.baseApplications.findOne(query, { projection: { image: 1, url: 1 } })
  if (!baseApp) {
    res.status(404).send()
    return
  }
  const imageUrl = baseApp.image || baseApp.url.replace(/\/$/, '') + '/thumbnail.png'
  await getThumbnail(req, res, imageUrl)
})
