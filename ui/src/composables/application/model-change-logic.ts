// Pure logic of the model change a validation applies, extracted for unit testing.

type BaseAppRef = { title?: string, version?: string }
type AppModels = { url?: string, urlDraft?: string, baseApp?: BaseAppRef, baseAppDraft?: BaseAppRef }

/** the live model and the draft's, when the draft moved to another one: Validate applies it */
export const pendingModelChange = (app: AppModels) => {
  if (!app.urlDraft || app.urlDraft === app.url) return null
  return {
    from: { title: app.baseApp?.title ?? app.url, version: app.baseApp?.version },
    to: { title: app.baseAppDraft?.title ?? app.urlDraft, version: app.baseAppDraft?.version }
  }
}
