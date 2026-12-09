import log from '@data-fair/lib-node/log.js'
import config from '#config'
import elasticsearch, { type ClientOptions, type Client } from '@elastic/elasticsearch'
import { guardedConnection } from './es-connection.ts'
import { startEsPoolMetrics } from './datasets/es/pool-metrics.ts'

// the ingest pipeline is cluster-wide: one per indices prefix so that several data-fair instances can share an ES
export const attachmentPipelineId = `attachment-${config.indicesPrefix}`

export class DfEs {
  private _client?: Client

  get client () {
    if (!this._client) throw new Error('db was not connected')
    return this._client
  }

  async connect () {
    let node = config.elasticsearch.nodes
    if (!node) {
      node = config.elasticsearch.host
      if (!node.startsWith('http')) node = 'http://' + node
    }
    const options: ClientOptions = {
      node,
      auth: config.elasticsearch.auth,
      requestTimeout: 240000, // same as timeout in bulk indexing requests
      Connection: guardedConnection(config.elasticsearch.maxTargetBytes),
      ...config.elasticsearch.options
    }
    if (config.elasticsearch.ca) {
      options.tls = options.tls ?? {} // note, in v8 this becomes "tls"
      options.tls.ca = config.elasticsearch.ca
    }
    const client = new elasticsearch.Client(options)
    try {
      await client.ping()
    } catch (err) {
      // 1 retry after 2s
      // solve the quite common case in docker compose of the service starting at the same time as the elasticsearh node
      await new Promise(resolve => setTimeout(resolve, 2000))
      await client.ping()
    }
    const clusterSettings = await client.cluster.getSettings({ flat_settings: true })
    if (!clusterSettings.persistent['indices.id_field_data.enabled'] || clusterSettings.persistent['action.destructive_requires_name'] !== 'false') {
      log.info('patch some ES cluster settings', { clusterSettings })
      clusterSettings.persistent['indices.id_field_data.enabled'] = 'true'
      // WARNING: this setting is cluster-wide. On an ES shared by several data-fair instances,
      // a wildcard index deletion must always include config.indicesPrefix.
      clusterSettings.persistent['action.destructive_requires_name'] = 'false'
      await client.cluster.putSettings(clusterSettings)
    }
    this._client = client
    startEsPoolMetrics(client, (config.elasticsearch.options as any)?.agent?.connections ?? 256)
  }

  async init () {
    await this.connect()
    await this.client.ingest.putPipeline({
      id: attachmentPipelineId,
      body: {
        description: 'Extract information from attached files',
        processors: [{
          attachment: {
            field: '_file_raw',
            target_field: '_file',
            ignore_missing: true,
            properties: ['content', 'content_type', 'content_length']
          },
          remove: {
            field: '_file_raw',
            ignore_missing: true
          }
        }]
      }
    })
  }
}

const dfEs = new DfEs()

export default dfEs
