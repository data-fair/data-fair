import type { Ref } from 'vue'
import { useAgentTool } from '@data-fair/lib-vue-agents'
import { createAgentTranslator, agentToolError } from '~/composables/agent/utils'
import { checkBaseAppChange, baseAppChangeResult } from './agent-base-app-tools-logic'

const messages: Record<string, Record<string, string>> = {
  fr: { setApplicationBaseApp: 'Changer le modèle d\'application du brouillon' },
  en: { setApplicationBaseApp: 'Change the application model of the draft' }
}

/**
 * The application configuration page: move the draft to another base application, a newer version or the replacement
 * a deprecated one names, as the page's version select does. The configuration stays in the draft until rewritten,
 * and the person validates both together.
 */
export function useAgentApplicationBaseAppTool (
  locale: Ref<string>,
  opts: {
    canWrite: () => boolean
    currentUrl: () => string | undefined
    change: (url: string) => Promise<void>
    baseAppDraft: () => { title?: string, version?: string, url: string } | undefined
  }
) {
  const t = createAgentTranslator(messages, locale)

  useAgentTool({
    name: 'set_application_base_app',
    description: 'Move the draft of the application open on this page to another base application: a newer version of its model (describe_application gives baseApp.upgrade), or the replacement a deprecated model names in its description. Take the url from list_base_applications. Only the draft changes; the user validates.',
    annotations: { title: t('setApplicationBaseApp') },
    inputSchema: {
      type: 'object' as const,
      properties: {
        url: { type: 'string' as const, description: 'The url of the base application (list_base_applications)' }
      },
      required: ['url'] as const
    },
    execute: async (params) => {
      if (!opts.canWrite()) return 'You cannot change the configuration of this application.'
      const refusal = checkBaseAppChange(params.url, opts.currentUrl())
      if (refusal) return refusal
      try {
        await opts.change(params.url)
      } catch (err) {
        return agentToolError('set_application_base_app', err)
      }
      return baseAppChangeResult(opts.baseAppDraft() ?? { url: params.url })
    }
  })
}
