export default {
  port: 'PORT',
  mode: 'MODE',
  apiKeysExpirationCron: 'API_KEYS_EXPIRATION_CRON',
  binPurgeCron: 'BIN_PURGE_CRON',
  orphanIndicesCron: 'ORPHAN_INDICES_CRON',
  publicUrl: 'PUBLIC_URL',
  oldPublicUrl: 'OLD_PUBLIC_URL',
  wsPublicUrl: 'WS_PUBLIC_URL',
  dataDir: 'DATA_DIR',
  tmpDir: 'TMP_DIR',
  filesStorage: 'FILES_STORAGE',
  indicesPrefix: 'INDICES_PREFIX',
  readBytesBudget: {
    __name: 'READ_BYTES_BUDGET',
    __format: 'json'
  },
  readBytesMaxPage: {
    __name: 'READ_BYTES_MAX_PAGE',
    __format: 'json'
  },
  readBytesBlocking: {
    __name: 'READ_BYTES_BLOCKING',
    __format: 'json'
  },
  s3: {
    region: 'S3_REGION',
    endpoint: 'S3_ENDPOINT',
    bucket: 'S3_BUCKET',
    credentials: {
      accessKeyId: 'S3_ACCESS_KEY_ID',
      secretAccessKey: 'S3_SECRET_ACCESS_KEY',
    }
  },
  integrity: {
    active: {
      __name: 'INTEGRITY_ACTIVE',
      __format: 'json'
    },
    s3: {
      region: 'INTEGRITY_S3_REGION',
      endpoint: 'INTEGRITY_S3_ENDPOINT',
      bucket: 'INTEGRITY_S3_BUCKET',
      credentials: {
        accessKeyId: 'INTEGRITY_S3_ACCESS_KEY_ID',
        secretAccessKey: 'INTEGRITY_S3_SECRET_ACCESS_KEY',
      },
      forcePathStyle: {
        __name: 'INTEGRITY_S3_FORCE_PATH_STYLE',
        __format: 'json'
      }
    },
    retention: {
      days: {
        __name: 'INTEGRITY_RETENTION_DAYS',
        __format: 'json'
      }
    },
    attribution: {
      active: {
        __name: 'INTEGRITY_ATTRIBUTION_ACTIVE',
        __format: 'json'
      },
      retentionDays: {
        __name: 'INTEGRITY_ATTRIBUTION_RETENTION_DAYS',
        __format: 'json'
      }
    },
    lines: {
      maxLines: {
        __name: 'INTEGRITY_LINES_MAX_LINES',
        __format: 'json'
      }
    },
    index: {
      windows: {
        __name: 'INTEGRITY_INDEX_WINDOWS',
        __format: 'json'
      },
      windowSize: {
        __name: 'INTEGRITY_INDEX_WINDOW_SIZE',
        __format: 'json'
      },
      sampleCap: {
        __name: 'INTEGRITY_INDEX_SAMPLE_CAP',
        __format: 'json'
      }
    },
    lockWaitMs: {
      __name: 'INTEGRITY_LOCK_WAIT_MS',
      __format: 'json'
    },
    adminSyncBudgetMs: {
      __name: 'INTEGRITY_ADMIN_SYNC_BUDGET_MS',
      __format: 'json'
    },
    trail: {
      dateSkewHours: {
        __name: 'INTEGRITY_TRAIL_DATE_SKEW_HOURS',
        __format: 'json'
      }
    },
    realertDays: {
      __name: 'INTEGRITY_REALERT_DAYS',
      __format: 'json'
    },
    maxUnknownDays: {
      __name: 'INTEGRITY_MAX_UNKNOWN_DAYS',
      __format: 'json'
    }
  },
  integrityCheckCron: 'INTEGRITY_CHECK_CRON',
  sessionDomain: 'SESSION_DOMAIN',
  directoryUrl: 'DIRECTORY_URL',
  privateDirectoryUrl: 'PRIVATE_DIRECTORY_URL',
  captureUrl: 'CAPTURE_URL',
  privateCaptureUrl: 'PRIVATE_CAPTURE_URL',
  privateCatalogsUrl: 'PRIVATE_CATALOGS_URL',
  privateEventsUrl: 'PRIVATE_EVENTS_URL',
  privatePortalsManagerUrl: 'PRIVATE_PORTALS_MANAGER_URL',
  privatePortalUrl: 'PRIVATE_PORTAL_URL',
  privateProcessingsUrl: 'PRIVATE_PROCESSINGS_URL',
  privateMetricsUrl: 'PRIVATE_METRICS_URL',
  privateAgentsUrl: 'PRIVATE_AGENTS_URL',
  privateOpenapiViewerUrl: 'PRIVATE_OPENAPI_VIEWER_URL',
  privateRegistryUrl: 'PRIVATE_REGISTRY_URL',
  subscriptionUrl: 'SUBSCRIPTION_URL',
  mongo: {
    url: 'MONGO_URL',
    maxBulkOps: {
      __name: 'MONGO_MAX_BULK_OPS',
      __format: 'json'
    },
    options: {
      __name: 'MONGO_OPTIONS',
      __format: 'json'
    }
  },
  cache: {
    publicMaxAge: {
      __name: 'CACHE_PUBLIC_MAX_AGE',
      __format: 'json'
    },
    timestampedPublicMaxAge: {
      __name: 'CACHE_TIMESTAMPED_PUBLIC_MAX_AGE',
      __format: 'json'
    },
    // size of cache of vector tiles in mongodb (in mb)
    mongoSize: {
      __name: 'CACHE_MONGO_SIZE',
      __format: 'json'
    },
    reverseProxyCache: 'REVERSE_PROXY_CACHE'
  },
  tiles: {
    maxThreads: {
      __name: 'TILES_MAX_THREADS',
      __format: 'json'
    }
  },
  elasticsearch: {
    host: 'ES_HOST',
    nodes: {
      __name: 'ES_NODES',
      __format: 'json'
    },
    auth: {
      __name: 'ES_AUTH',
      __format: 'json'
    },
    options: {
      __name: 'ES_OPTIONS',
      __format: 'json'
    },
    ca: 'ES_CA',
    defaultAnalyzer: 'ES_DEFAULT_ANALYZER',
    maxBulkLines: {
      __name: 'ES_MAX_BULK_LINES',
      __format: 'json'
    },
    maxBulkChars: {
      __name: 'ES_MAX_BULK_CHARS',
      __format: 'json'
    },
    maxShardSize: {
      __name: 'ES_MAX_SHARD_SIZE',
      __format: 'json'
    },
    nbReplicas: {
      __name: 'ES_NB_REPLICAS',
      __format: 'json'
    },
    searchTimeout: 'ES_SEARCH_TIMEOUT',
    chunkBytes: {
      __name: 'ES_CHUNK_BYTES',
      __format: 'json'
    },
    maxTargetBytes: {
      __name: 'ES_MAX_TARGET_BYTES',
      __format: 'json'
    }
  },
  secretKeys: {
    identities: 'SECRET_IDENTITIES',
    limits: 'SECRET_LIMITS',
    catalogs: 'SECRET_CATALOGS',
    events: 'SECRET_EVENTS',
    sendMails: 'SECRET_SENDMAILS',
    ignoreRateLimiting: 'SECRET_IGNORE_RATE_LIMITING',
    registry: 'SECRET_REGISTRY',
    portals: 'SECRET_PORTALS',
    capture: 'SECRET_CAPTURE',
    pseudoSession: 'SECRET_PSEUDO_SESSION'
  },
  brand: {
    logo: 'BRAND_LOGO',
    title: 'BRAND_TITLE',
    description: 'BRAND_DESCRIPTION',
    url: 'BRAND_URL',
    embed: 'BRAND_EMBED'
  },
  theme: {
    dark: {
      __name: 'THEME_DARK',
      __format: 'json'
    },
    colors: {
      primary: 'THEME_PRIMARY',
      secondary: 'THEME_SECONDARY',
      accent: 'THEME_ACCENT',
      error: 'THEME_ERROR',
      info: 'THEME_INFO',
      success: 'THEME_SUCCESS',
      warning: 'THEME_WARNING'
    },
    darkColors: {
      primary: 'THEME_DARK_PRIMARY',
      secondary: 'THEME_DARK_SECONDARY',
      accent: 'THEME_DARK_ACCENT',
      error: 'THEME_DARK_ERROR',
      info: 'THEME_DARK_INFO',
      success: 'THEME_DARK_SUCCESS',
      warning: 'THEME_DARK_WARNING'
    },
    cssUrl: 'THEME_CSS_URL',
    cssText: 'THEME_CSS_TEXT'
  },
  darkModeSwitch: {
    __name: 'DARK_MODE_SWITCH',
    __format: 'json'
  },
  defaultLimits: {
    totalStorage: {
      __name: 'DEFAULT_LIMITS_TOTAL_STORAGE',
      __format: 'json'
    },
    totalIndexed: {
      __name: 'DEFAULT_LIMITS_TOTAL_INDEXED',
      __format: 'json'
    },
    datasetStorage: {
      __name: 'DEFAULT_LIMITS_DATASET_STORAGE',
      __format: 'json'
    },
    datasetIndexed: {
      __name: 'DEFAULT_LIMITS_DATASET_INDEXED',
      __format: 'json'
    },
    nbDatasets: {
      __name: 'DEFAULT_LIMITS_NB_DATASETS',
      __format: 'json'
    },
    nbApplications: {
      __name: 'DEFAULT_LIMITS_NB_APPLICATIONS',
      __format: 'json'
    },
    maxSpreadsheetSize: {
      __name: 'DEFAULT_LIMITS_MAX_SPREADSHEET_SIZE',
      __format: 'json'
    },
    apiRate: {
      anonymous: {
        duration: 'DEFAULT_LIMITS_API_RATE_ANONYMOUS_DURATION',
        nb: 'DEFAULT_LIMITS_API_RATE_ANONYMOUS_NB',
        computeMs: {
          __name: 'DEFAULT_LIMITS_API_RATE_ANONYMOUS_COMPUTE_MS',
          __format: 'json'
        },
        bandwidth: {
          dynamic: 'DEFAULT_LIMITS_API_RATE_ANONYMOUS_BANDWIDTH_DYNAMIC',
          static: 'DEFAULT_LIMITS_API_RATE_ANONYMOUS_BANDWIDTH_STATIC'
        }
      },
      user: {
        duration: 'DEFAULT_LIMITS_API_RATE_USER_DURATION',
        nb: 'DEFAULT_LIMITS_API_RATE_USER_NB',
        computeMs: {
          __name: 'DEFAULT_LIMITS_API_RATE_USER_COMPUTE_MS',
          __format: 'json'
        },
        bandwidth: {
          dynamic: 'DEFAULT_LIMITS_API_RATE_USER_BANDWIDTH_DYNAMIC',
          static: 'DEFAULT_LIMITS_API_RATE_USER_BANDWIDTH_STATIC'
        }
      },
      remoteService: {
        duration: 'DEFAULT_LIMITS_API_RATE_REMOTE_SERVICE_DURATION',
        nb: 'DEFAULT_LIMITS_API_RATE_REMOTE_SERVICE_NB',
        bandwidth: {
          dynamic: 'DEFAULT_LIMITS_API_RATE_REMOTE_SERVICE_BANDWIDTH_DYNAMIC'
        }
      }
    }
  },
  worker: {
    interval: {
      __name: 'WORKER_INTERVAL',
      __format: 'json'
    },
    baseConcurrency: {
      __name: 'WORKER_BASE_CONCURRENCY',
      __format: 'json'
    },
    concurrencyLimitPerAccount: {
      __name: 'WORKER_CONCURRENCY_LIMIT_PER_ACCOUNT',
      __format: 'json'
    },
    errorRetryDelay: {
      __name: 'WORKER_ERROR_RETRY_DELAY',
      __format: 'json'
    },
    closeTimeout: {
      __name: 'WORKER_CLOSE_TIMEOUT',
      __format: 'json'
    },
  },
  applications: {
    __name: 'APPLICATIONS',
    __format: 'json'
  },
  applicationsPrivateMapping: {
    __name: 'APPLICATIONS_PRIVATE_MAPPING',
    __format: 'json'
  },
  applicationsDirectories: {
    __name: 'APPLICATIONS_DIRECTORIES',
    __format: 'json'
  },
  baseAppsCategories: {
    __name: 'BASE_APPS_CATEGORIES',
    __format: 'json'
  },
  remoteServices: {
    __name: 'REMOTE_SERVICES',
    __format: 'json'
  },
  remoteServicesPrivateMapping: {
    __name: 'REMOTE_SERVICES_PRIVATE_MAPPING',
    __format: 'json'
  },
  defaultRemoteKey: {
    value: 'DEFAULT_REMOTE_KEY'
  },
  catalogs: {
    __name: 'CATALOGS',
    __format: 'json'
  },
  disableSharing: {
    __name: 'DISABLE_SHARING',
    __format: 'json'
  },
  disableApplications: {
    __name: 'DISABLE_APPLICATIONS',
    __format: 'json'
  },
  disableRemoteServices: {
    __name: 'DISABLE_REMOTE_SERVICES',
    __format: 'json'
  },
  disablePublicationSites: {
    __name: 'DISABLE_PUBLICATION_SITES',
    __format: 'json'
  },
  info: {
    termsOfService: 'INFO_TOS',
    contact: {
      __name: 'INFO_CONTACT',
      __format: 'json'
    }
  },
  ogr2ogr: {
    skip: {
      __name: 'OGR2OGR_SKIP',
      __format: 'json'
    },
    timeout: {
      __name: 'OGR2OGR_TIMEOUT',
      __format: 'json'
    }
  },
  extraNavigationItems: {
    __name: 'EXTRA_NAV_ITEMS',
    __format: 'json'
  },
  extraTodoItems: {
    __name: 'EXTRA_TODO_ITEMS',
    __format: 'json'
  },
  extraAdminNavigationItems: {
    __name: 'EXTRA_ADMIN_NAV_ITEMS',
    __format: 'json'
  },
  extraDocLinks: {
    __name: 'EXTRA_DOC_LINKS',
    __format: 'json'
  },
  extraApiDocs: {
    __name: 'EXTRA_API_DOCS',
    __format: 'json'
  },
  dateFormats: {
    __name: 'DATE_FORMATS',
    __format: 'json'
  },
  dateTimeFormats: {
    __name: 'DATE_TIME_FORMATS',
    __format: 'json'
  },
  defaultTimeZone: 'DEFAULT_TIME_ZONE',
  defaultProjections: {
    __name: 'DEFAULT_PROJECTIONS',
    __format: 'json'
  },
  i18n: {
    locales: 'I18N_LOCALES',
    defaultLocale: 'I18N_DEFAULT_LOCALE'
  },
  observer: {
    active: {
      __name: 'OBSERVER_ACTIVE',
      __format: 'json'
    },
    port: 'OBSERVER_PORT'
  },
  agentkeepaliveOptions: {
    __name: 'AGENTKEEPALIVE_OPTIONS',
    __format: 'json'
  },
  clamav: {
    active: {
      __name: 'CLAMAV_ACTIVE',
      __format: 'json'
    },
    host: 'CLAMAV_HOST',
    port: 'CLAMAV_PORT',
    dataDir: 'CLAMAV_DATA_DIR'
  },
  assertImmutable: {
    __name: 'ASSERT_IMMUTABLE',
    __format: 'json'
  },
  extensionUpdateDelay: {
    __name: 'EXTENSION_UPDATE_DELAY',
    __format: 'json'
  },
  extensionsBatchSize: {
    __name: 'EXTENSIONS_BATCH_SIZE',
    __format: 'json'
  },
  compatODS: {
    __name: 'COMPAT_ODS',
    __format: 'json'
  }
}
