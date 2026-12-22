import { isMainThread } from 'node:worker_threads'
import mongo from '#mongo'
import config from '#config'
import eventsQueue from '@data-fair/lib-node/events-queue.js'
import { httpError } from '@data-fair/lib-utils/http-errors.js'
import type { AccountKeys, SessionStateAuthenticated } from '@data-fair/lib-express'
import { notShelved } from '../bin/operations.ts'
import * as permissions from '../misc/utils/permissions.ts'
import type { Application } from '#types'

export type UserVisualisationsSettings = { enabled?: boolean, baseApplications?: string[], maxPerUser?: number }

const defaultMaxPerUser = 20

const assertBaseApplication = (settings: UserVisualisationsSettings | undefined, url: string) => {
  if (settings?.baseApplications?.length && !settings.baseApplications.includes(url)) {
    throw httpError(400, 'this base application is not offered on this portal')
  }
}

export const siteKey = (publicationSite: { type: string, id: string }) => `${publicationSite.type}:${publicationSite.id}`

export const siteSettings = (publicationSite: any): UserVisualisationsSettings | undefined =>
  publicationSite?.settings?.userVisualisations

/**
 * A personal application created through a portal domain whose site enables user visualisations is tagged with
 * that site. The tag is never read from the body: it only comes from the host the request was made on.
 */
export const initOriginSite = async (application: any, owner: AccountKeys, publicationSite: any, sessionState: SessionStateAuthenticated) => {
  delete application.originSite
  if (!publicationSite) return
  if (owner.type !== 'user' || owner.id !== sessionState.user.id) return
  const settings = siteSettings(publicationSite)
  if (!settings?.enabled) throw httpError(403, 'user visualisations are not enabled on this portal')
  assertBaseApplication(settings, application.url)
  const originSite = siteKey(publicationSite)
  const count = await mongo.applications.countDocuments({ 'owner.type': owner.type, 'owner.id': owner.id, originSite, ...notShelved })
  if (count >= (settings.maxPerUser ?? defaultMaxPerUser)) throw httpError(429, 'too many visualisations on this portal')
  application.originSite = originSite
}

const datasetIdOf = (ref: { id?: string, href?: string }) => ref.id ?? ref.href?.split('/api/v1/datasets/')[1]

/** the datasets a user visualisation may use: public and published on its site */
export const unavailableDatasets = async (application: Pick<Application, 'originSite'>, appConfig: any) => {
  const refs: { id?: string, href?: string, title?: string }[] = appConfig?.datasets ?? []
  const ids = refs.map(datasetIdOf).filter((id): id is string => !!id)
  const datasets = await mongo.datasets.find({ id: { $in: ids }, ...notShelved })
    .project({ _id: 0, id: 1, title: 1, owner: 1, permissions: 1, publicationSites: 1 }).toArray()
  const unavailable: { id: string, title?: string }[] = []
  for (const ref of refs) {
    const id = datasetIdOf(ref)
    const dataset = datasets.find(d => d.id === id)
    const ok = dataset && dataset.publicationSites?.includes(application.originSite) && permissions.isPublic('datasets', dataset as any)
    if (!ok) unavailable.push({ id: id ?? '', title: dataset?.title ?? ref.title })
  }
  return unavailable
}

export const assertDatasetsAllowed = async (application: Application, appConfig: any) => {
  if (!application.originSite) return
  const unavailable = await unavailableDatasets(application, appConfig)
  if (unavailable.length) {
    throw httpError(400, `datasets must be public and published on the portal: ${unavailable.map(d => d.title || d.id).join(', ')}`)
  }
}

const publicationKeys = ['publications', 'publicationSites', 'requestedPublicationSites']

/** what a PATCH or a PUT may not do to a user visualisation: the rules of its creation and of its configuration routes */
export const assertWrite = async (application: Application, body: any) => {
  if (!application.originSite) return
  for (const key of publicationKeys) {
    if (body?.[key]?.length) throw httpError(400, 'a user visualisation cannot be published directly, propose it to the portal')
  }
  for (const key of ['configuration', 'configurationDraft']) {
    if (body?.[key]) await assertDatasetsAllowed(application, body[key])
  }
  const urls = [body?.url, body?.urlDraft].filter(url => url && url !== application.url)
  if (!urls.length) return
  const [type, id] = application.originSite.split(':')
  const settings = await mongo.settings.findOne(
    { publicationSites: { $elemMatch: { type, id } } },
    { projection: { publicationSites: { $elemMatch: { type, id } } } }
  )
  if (!settings?.publicationSites?.[0]) throw httpError(400, 'the portal of this visualisation no longer exists')
  for (const url of urls) assertBaseApplication(siteSettings(settings.publicationSites[0]), url)
}

/** others than its author only read a user visualisation: everyone, the logged-in users, or named users */
export const assertPermissions = (application: Application, permissions: any) => {
  if (!application.originSite || !Array.isArray(permissions)) return
  for (const permission of permissions) {
    const readOnly = !permission.operations?.length && (permission.classes ?? []).every((c: string) => c === 'read' || c === 'list')
    if (!readOnly || (permission.type && permission.type !== 'user')) {
      throw httpError(400, 'a user visualisation can only be shared for reading, with everyone or with users')
    }
  }
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))

/** one error status and one notification per loss of a dataset, not one per view */
export const markDatasetUnavailable = async (application: Application, unavailable: { id: string, title?: string }[]) => {
  const message = `datasetUnavailable: ${unavailable.map(d => d.title || d.id).join(', ')}`
  if (application.errorMessage === message) return
  const previous = await mongo.applications.findOneAndUpdate(
    { id: application.id },
    { $set: { status: 'error', errorMessage: message } },
    { projection: { errorMessage: 1 } }
  )
  if (previous?.errorMessage === message || application.owner.type !== 'user') return
  if (!config.privateEventsUrl || !isMainThread) return
  eventsQueue.pushNotification({
    topic: { key: `data-fair:application-dataset-unavailable:${application.id}` },
    recipient: { id: application.owner.id, name: application.owner.name },
    // a notification carries one language: the portals are French first
    title: `Votre visualisation « ${application.title} » n'est plus disponible`,
    body: `Un jeu de données qu'elle utilise a été supprimé, dépublié ou rendu privé : ${unavailable.map(d => d.title || d.id).join(', ')}.`
  })
}

/** back to configured once its datasets are available again */
export const clearDatasetUnavailable = async (application: Application) => {
  if (!String(application.errorMessage ?? '').startsWith('datasetUnavailable')) return
  await mongo.applications.updateOne({ id: application.id }, { $set: { status: 'configured' }, $unset: { errorMessage: '' } })
}

export const unavailablePage = (unavailable: { id: string, title?: string }[]) => `<!DOCTYPE html>
<html lang="fr"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Visualisation indisponible</title>
<style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:90vh;margin:0;color:#444}main{max-width:32rem;padding:1rem;text-align:center}</style>
</head><body><main><h1>Visualisation indisponible</h1>
<p>Cette visualisation utilise des données qui ne sont plus disponibles sur ce portail : ${unavailable.map(d => escapeHtml(d.title || d.id)).join(', ')}.</p>
</main></body></html>`

/** the copy a portal keeps of a visualisation one of its users proposed as a reuse: owned by the portal owner, reachable by its link */
export const copyToSiteOwner = async (source: Application, proposal: { site: string, owner: AccountKeys, submitter: { type: string, id: string } }) => {
  if (source.originSite !== proposal.site) throw httpError(400, 'this visualisation does not belong to this portal')
  if (source.owner.type !== proposal.submitter.type || source.owner.id !== proposal.submitter.id) throw httpError(403, 'only its author may propose a visualisation')
  return {
    url: source.url,
    title: source.title,
    ...(source.summary ? { summary: source.summary } : {}),
    ...(source.description ? { description: source.description } : {}),
    configuration: source.configuration,
    proposedFrom: { site: proposal.site, application: source.id, submitter: { type: proposal.submitter.type, id: proposal.submitter.id } }
  }
}
