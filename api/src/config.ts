import type { ApiConfig } from '../config/type/index.ts'
import { assertValid } from '../config/type/index.ts'
import config from 'config'
import { assertDefaultProjections } from './projections/registry.ts'

export type { ApiConfig } from '../config/type/index.ts'

const apiConfig = config

assertValid(apiConfig, { lang: 'en', name: 'config', internal: true })

assertDefaultProjections((apiConfig as ApiConfig).defaultProjections)

export default apiConfig as ApiConfig
