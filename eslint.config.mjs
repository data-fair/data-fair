import neostandard from 'neostandard'
import dfLibRecommended from '@data-fair/lib-utils/eslint/recommended.js'

export default [
  { ignores: ['ui/', '**/.type/', 'data/', 'dev/', 'docs/', 'parquet-writer/', 'xlsx-reader/', 'native-utils/', 'benchmark/.cache/', '**/*.peg.js', '**/*.d.ts', 'agent-tools/**/*.js'] },
  ...dfLibRecommended,
  ...neostandard({ ts: true }),
  {
    files: ['api/src/**/*.ts', 'api/src/**/*.js', 'api/index.ts'],
    rules: { 'no-console': 'error' }
  },
  {
    // Target the specific folder
    files: ['tests/**/*.ts'],
    rules: {
      'no-empty-pattern': 'off'
    }
  }
]
