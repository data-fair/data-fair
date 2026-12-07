import { type MaybeRefOrGetter, toValue } from 'vue'
import axios, { type CancelTokenSource } from 'axios'
import { useUploadLeaveGuard } from '~/composables/use-upload-leave-guard'

const messages = {
  fr: { cancelled: 'Chargement annulé par l\'utilisateur', fileTooLarge: 'Le fichier est trop volumineux pour être importé' },
  en: { cancelled: 'Loading cancelled by user', fileTooLarge: 'The file is too large to be imported' }
}

/**
 * Send a dataset file with its progress, a cancel action and a guard against leaving the page meanwhile.
 * `post` resolves to null when the user cancelled, and throws a readable error on a 413.
 */
export const useFileUpload = (locale: MaybeRefOrGetter<string>) => {
  const t = (key: 'cancelled' | 'fileTooLarge') => (messages[toValue(locale) as 'fr' | 'en'] ?? messages.en)[key]
  const uploading = ref(false)
  const progress = ref<{ loaded: number, total?: number }>({ loaded: 0 })
  const percent = computed(() => progress.value.total ? (progress.value.loaded / progress.value.total) * 100 : 0)
  let cancelSource: CancelTokenSource | null = null
  const cancel = () => cancelSource?.cancel(t('cancelled'))

  const post = async <T = any>(url: string, formData: FormData, params?: Record<string, string>): Promise<T | null> => {
    cancelSource = axios.CancelToken.source()
    progress.value = { loaded: 0 }
    uploading.value = true
    try {
      const res = await axios.post<T>(url, formData, {
        params,
        cancelToken: cancelSource.token,
        onUploadProgress: (e) => {
          if (e.lengthComputable) progress.value = { loaded: e.loaded, total: e.total }
        }
      })
      return res.data
    } catch (error: any) {
      if (axios.isCancel(error)) return null
      if (error.response?.status === 413) throw new Error(t('fileTooLarge'))
      throw error
    } finally {
      uploading.value = false
    }
  }

  useUploadLeaveGuard(uploading, { locale, onConfirmLeave: cancel })

  return { uploading, progress, percent, cancel, post }
}
