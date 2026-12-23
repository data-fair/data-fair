// Pure logic of the application maintenance actions (robot buttons), extracted for unit testing.
// The work happens on the configuration page, where the form tools and set_application_base_app live:
// the upgrade and the migration start there, next to the version select; the error, shown on the application page,
// sends the assistant there first.

export type MaintenanceApp = {
  id: string
  title?: string
  baseApp?: {
    title?: string
    version?: string
    url?: string
    description?: string
    deprecated?: boolean
    upgrade?: { url: string, version: string, title?: string }
  }
  errorMessage?: string
}

const MAX_ERROR_LENGTH = 1000

export const configPath = (app: MaintenanceApp) => `/application/${app.id}/config`

const named = (app: MaintenanceApp) => `the application "${app.title ?? app.id}"`
const model = (app: MaintenanceApp) => `"${app.baseApp?.title ?? app.baseApp?.url}"${app.baseApp?.version ? ` (version ${app.baseApp.version})` : ''}`
const goToConfig = (app: MaintenanceApp, tools: string) => `First navigate to its configuration page, ${configPath(app)}, with navigate: ${tools} are there.`
const finish = 'Before asking the user to validate, look at the draft with datafair_preview_application (draft: true) and say what it shows and what changed for them. Never validate the draft yourself: the user reviews the preview and clicks Validate.'
// a new model can change what the person sees with the same configuration: only the two renders show it
const compareLive = 'Compare that preview with the live application, still on the previous model until the user validates (datafair_preview_application without draft), and tell the user what looks different: colours, labels, layout.'

/** the guidance of the configuration page, for the assistant, whenever the page is open */
export const configGuidance = ({ canWrite, hasDraft }: { canWrite: boolean, hasDraft: boolean }) => canWrite
  ? [
      'Application configuration page. Prepare with get_application_config_schema (the expected structure) and get_application_config_draft (the current state), then write through the appConfig_ form tools, following the app-config-form skill.',
      'The draft is only saved while the form is valid: always leave the form in a valid, complete state, or nothing is persisted. The form tools report the remaining errors.',
      'To move the application to a newer version of its model or to the replacement of a deprecated one, set_application_base_app changes the draft\'s base application; then rewrite the configuration for the new schema, and compare the draft\'s render with the live one (datafair_preview_application without draft).',
      'Before asking the user to validate, look at the draft with datafair_preview_application (draft: true) and say what it shows.',
      'Never validate the draft yourself — the user reviews the live preview and clicks Validate.',
      ...(hasDraft ? ['This application\'s draft has changes not validated yet. If you move to another page, say so before you navigate: the user validates it here, or the changes stay pending.'] : [])
    ].join(' ')
  : ''

/** a newer version of the application's model */
export const upgradeContext = (app: MaintenanceApp) => {
  const upgrade = app.baseApp?.upgrade
  return [
    `The user wants to move ${named(app)} from its model ${model(app)} to version ${upgrade?.version} of it, without losing what it shows today.`,
    `You are on its configuration page. The button the user clicked already moved the draft to version ${upgrade?.version} (url ${upgrade?.url}): the version select shows it. Do not move it again; only if a write says the draft is still on the previous version, call set_application_base_app with that url.`,
    'Read get_application_config_schema and get_application_config_draft, then rewrite the configuration for the new schema once with appConfig_setData and merge: false, keeping what the application showed.',
    finish,
    compareLive
  ].join(' ')
}

/** a deprecated model, whose description names its replacement */
export const deprecatedContext = (app: MaintenanceApp) => {
  const description = app.baseApp?.description
  return [
    `The model ${model(app)} of ${named(app)} is deprecated. The user wants the application to keep working, at the same address, showing the same things.`,
    description ? `The model's description says: « ${description} »` : 'Its description names no replacement: no replacement is named.',
    'You are on its configuration page. Find the replacement with list_base_applications.',
    'Then move the draft with set_application_base_app to the replacement and follow its result to rewrite the configuration for the new schema.',
    finish,
    compareLive
  ].join(' ')
}

/** the text of an error message on one line: the messages stored earlier may carry HTML */
export const plainText = (message: string) => {
  const text = message.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
  return text.length > MAX_ERROR_LENGTH ? text.slice(0, MAX_ERROR_LENGTH) + '…' : text
}

/** an application that reported an error */
export const errorContext = (app: MaintenanceApp) => [
  `${named(app)[0].toUpperCase()}${named(app).slice(1)} reported an error and the user wants it fixed.`,
  `The error: « ${plainText(app.errorMessage ?? '')} »`,
  goToConfig(app, 'the appConfig_ form tools'),
  'Find the cause before writing: read the configuration with get_application_config_draft and compare it with what the application reads, its datasets above all (their current schema: a column renamed or removed is a frequent cause).',
  'Then fix the configuration with the appConfig_ form tools, keeping what the application showed.',
  finish
].join(' ')
