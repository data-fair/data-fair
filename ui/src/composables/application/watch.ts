import type { ApplicationStore } from './application-store'

type WatchKey = 'draft-error' | 'error' | 'journal'

export const useApplicationWatch = (keys: WatchKey | WatchKey[], storeOverride?: ApplicationStore) => {
  const { id, application, journal } = storeOverride ?? useApplicationStore()
  if (!Array.isArray(keys)) keys = [keys]
  const ws = useWS('/data-fair/api/')

  if (keys.includes('draft-error')) {
    ws?.subscribe(`applications/${id}/draft-error`, (message) => {
      if (!application.value) return
      application.value.errorMessageDraft = message as string
    })
  }

  if (keys.includes('error')) {
    ws?.subscribe(`applications/${id}/error`, (message) => {
      if (!application.value) return
      application.value.errorMessage = message as string
      application.value.status = 'error'
    })
  }

  if (keys.includes('journal')) {
    ws?.subscribe(`applications/${id}/journal`, (event) => {
      if (!journal.value) return
      const journalEvent = event as any
      if (!journal.value.find((e: any) => e.date === journalEvent.date)) {
        journal.value.unshift(journalEvent)
      }
      if (journalEvent.type === 'error' && application.value) {
        application.value.errorMessage = journalEvent.data
        application.value.status = 'error'
      }
    })
  }
}
