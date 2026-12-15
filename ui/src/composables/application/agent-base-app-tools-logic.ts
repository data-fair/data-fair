// Pure logic of set_application_base_app, extracted for unit testing.

/** why the draft cannot move to `url`, or nothing */
export const checkBaseAppChange = (url: string, currentUrl: string | undefined): string | undefined => {
  if (!url) return 'Pass the url of the base application to move to.'
  if (!/^https?:\/\//.test(url)) return `"${url}" is not the url of a base application: take it from list_base_applications (its url field).`
  if (url === currentUrl) return 'The draft is already on this base application.'
}

/** what the agent is told once the draft is on the new base application */
export const baseAppChangeResult = (baseAppDraft: { title?: string, version?: string, url: string }) => [
  `The draft is now on ${baseAppDraft.title ?? baseAppDraft.url}${baseAppDraft.version ? ` (version ${baseAppDraft.version})` : ''}.`,
  'Its configuration is still the previous one: the form now follows the new configuration schema, and the preview may fail until the configuration matches it.',
  'Read get_application_config_schema and get_application_config_draft again, then rewrite the configuration for the new schema, keeping what the application showed, and remove the keys the new schema does not read: the new application ignores them.',
  'The form tools merge by default and keep every old key: write the new configuration once with appConfig_setData with merge: false, which replaces the whole configuration, then check the keys its result says were removed. Use the merging writes for the adjustments after that.',
  'The live application stays on the previous model until then: compare the draft (datafair_preview_application with draft: true) with it (datafair_preview_application without draft), and tell the user what looks different, colours, labels, layout, since a new model can change them with the same configuration.',
  'Nothing is live yet: the user reviews the preview and clicks Validate, which applies the new base application and the configuration together.'
].join(' ')
