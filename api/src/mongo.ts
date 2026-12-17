import { Mongo } from '@data-fair/lib-node/mongo.js'
import config from '#config'
import type { Application, ApplicationKey, DatasetInternal, Limits, RemoteService, BaseApp } from '#types'
import type { DepartmentSettings } from '#types/department-settings/index.js'
import type { Settings } from '#types/settings/index.js'

export class DfMongo {
  mongo: Mongo

  get client () {
    return this.mongo.client
  }

  get db () {
    return this.mongo.db
  }

  get datasets () {
    return this.mongo.db.collection<DatasetInternal & { _id: string }>('datasets')
  }

  get applications () {
    return this.mongo.db.collection<Application & { _id: string }>('applications')
  }

  get applicationsKeys () {
    return this.mongo.db.collection<ApplicationKey>('applications-keys')
  }

  get baseApplications () {
    return this.mongo.db.collection<BaseApp>('base-applications')
  }

  get limits () {
    return this.mongo.db.collection<Limits>('limits')
  }

  get settings () {
    return this.mongo.db.collection<Settings | DepartmentSettings>('settings')
  }

  get remoteServices () {
    return this.mongo.db.collection<RemoteService>('remote-services')
  }

  constructor () {
    this.mongo = new Mongo()
  }

  connected: boolean = false

  connect = async (singleSocket: boolean = false) => {
    if (this.connected) return
    const options = { ...config.mongo.options }
    if (singleSocket) options.maxPoolSize = 1
    await this.mongo.connect(config.mongo.url, options)
    this.connected = true
  }

  init = async () => {
    await this.connect()
    await this.mongo.configure({
      datasets: {
        id_1: [{ id: 1 }, { unique: true }],
        'unique-refs': [{ _uniqueRefs: 1, 'owner.type': 1, 'owner.id': 1 }, { unique: true }], // used to prevent conflicts accross ids and slugs
        'main-keys': { 'owner.type': 1, 'owner.id': 1, createdAt: -1 }, // used to fetch list sorted by creation
        // legacy $text index, no longer read by `q=` — kept only so pods running pre-6.20 code keep
        // answering during a rolling deploy, so it stays in its pre-6.20 shape. See docs/TODO.md 9a.
        fulltext: [{ title: 'text', summary: 'text', description: 'text', 'owner.name': 'text', 'owner.departmentName': 'text', keywords: 'text', 'topics.title': 'text' }, { weights: { title: 3, summary: 2 } }],
        // special purpose indexes for workers, etc
        'virtual.children_1': { 'virtual.children': 1 },
        publicationSites_1: { publicationSites: 1 },
        'rest.ttl.checkedAt_1': { 'rest.ttl.checkedAt': 1 },
        'rest.ttl.active_1': { 'rest.ttl.active': 1 },
        '_readApiKey.renewAt_1': { '_readApiKey.renewAt': 1 },
        _partialRestStatus_1: [{ _partialRestStatus: 1 }, { sparse: true }],
        _needsHistorizing_1: [{ _needsHistorizing: 1 }, { sparse: true }],
        esWarning_1: { esWarning: 1 },
        terms: { _terms: 1 },
        'owner-terms': { 'owner.type': 1, 'owner.id': 1, _terms: 1 },
        _needsSearchIndex_1: [{ _needsSearchIndex: 1 }, { sparse: true }],
        // geographic density: the backfill drain, and the sort keys of the admin view
        _needsGeoDensity_1: [{ _needsGeoDensity: 1 }, { sparse: true }],
        '_geoDensity.rank_1': [{ '_geoDensity.rank': 1 }, { sparse: true }],
        '_geoDensity.rankAll_1': [{ '_geoDensity.rankAll': 1 }, { sparse: true }],
        'partOf.id_1': [{ 'partOf.id': 1 }, { sparse: true }],
        'shelved.at_1': [{ 'shelved.at': 1 }, { sparse: true }]
      },
      'remote-services': {
        id_1: [{ id: 1 }, { unique: true }],
        fulltext: [{ title: 'text', description: 'text' }, { weights: { title: 2 } }],
        'virtualDatasets-active': { 'virtualDatasets.active': 1 },
        'virtualDatasets-parent': { 'virtualDatasets.parent.id': 1 },
        'standardSchema-active': { 'standardSchema.active': 1 }
      },
      'base-applications': {
        url_1: [{ url: 1 }, { unique: true }],
        id_1: [{ id: 1 }, { unique: true }],
        fulltext: [{ title: 'text', description: 'text', 'meta.title': 'text', 'meta.description': 'text', 'meta.application-name': 'text' }, { weights: { title: 2 } }]
      },
      applications: {
        id_1: [{ id: 1 }, { unique: true }],
        'unique-refs': [{ _uniqueRefs: 1, 'owner.type': 1, 'owner.id': 1 }, { unique: true }], // used to prevent conflicts accross ids and slugs
        'main-keys': { 'owner.type': 1, 'owner.id': 1, createdAt: -1 }, // used to fetch list sorted by creation
        // legacy $text index, see the datasets one above
        fulltext: [{ title: 'text', summary: 'text', description: 'text', 'owner.name': 'text', 'owner.departmentName': 'text' }, { weights: { title: 3, summary: 2 } }],
        // get linked applications
        'configuration.datasets.href_1': { 'configuration.datasets.href': 1 },
        'datasets-id': [{ 'configuration.datasets.id': 1 }, { sparse: true }],
        'child-app-id': [{ 'configuration.applications.id': 1 }, { sparse: true }],
        terms: { _terms: 1 },
        'owner-terms': { 'owner.type': 1, 'owner.id': 1, _terms: 1 },
        _needsSearchIndex_1: [{ _needsSearchIndex: 1 }, { sparse: true }],
        'partOf.id_1': [{ 'partOf.id': 1 }, { sparse: true }],
        'shelved.at_1': [{ 'shelved.at': 1 }, { sparse: true }]
      },
      'applications-keys': {
        'keys.id_1': { 'keys.id': 1 }
      },
      settings: {
        'main-keys': [{ type: 1, id: 1, department: 1 }, { unique: true }],
        'apiKeys.key_1': [{ 'apiKeys.key': 1 }, { sparse: true }],
        'publicationSites.url_1': [{ 'publicationSites.url': 1 }, { sparse: true }]
      },
      // shared extensions cache with a 10 days expiration delay
      'extensions-cache': {
        'main-keys': { extensionKey: 1, input: 1 },
        expiration: [{ lastUsed: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 10 }]
      },
      journals: {
        'type_1_id_1_owner.type_1_owner.id_1': { type: 1, id: 1, 'owner.type': 1, 'owner.id': 1 }
      },
      // thumbnails cache with a 10 days expiration delay
      'thumbnails-cache': {
        'main-keys': [{ url: 1, width: 1, height: 1, fit: 1, position: 1 }, { unique: true }],
        expiration: [{ lastUpdated: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 10 }]
      },
      limits: {
        fulltext: [{ id: 'text', name: 'text' }, { name: 'fulltext' }],
        'limits-find-current': [{ type: 1, id: 1 }, { unique: true }]
      }
    })
  }
}

const dfMongo = new DfMongo()

export default dfMongo
