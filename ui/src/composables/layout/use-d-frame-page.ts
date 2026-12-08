import { watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import createStateChangeAdapter from '@data-fair/frame/lib/vue-router/state-change-adapter'
import { useBreadcrumbs } from './use-breadcrumbs'

export function useDFramePage () {
  const router = useRouter()
  const route = useRoute()
  const breadcrumbs = useBreadcrumbs()

  // Create adapter once — do NOT use computed(), as each instance registers
  // a router.afterEach() listener. Recreating would leak listeners.
  const stateChangeAdapter = createStateChangeAdapter(router)

  // The framed page posts the crumbs of its next view before its state change moves the host's route, and the
  // host clears the crumbs on a change of route: the last ones posted are drawn again once the route has moved,
  // while the route stays in this page (the first segment of its path). Leaving the page unmounts it, which
  // stops this watcher.
  const segment = (path: string) => path.split('/')[1]
  const pageSegment = segment(route.path)
  let lastPosted: { breadcrumbs?: { text: string, to?: string }[] } | undefined
  watch(() => route.name, () => {
    if (lastPosted && segment(route.path) === pageSegment) breadcrumbs.receive(lastPosted)
  }, { flush: 'post' })

  function onMessage (message: { detail?: Record<string, unknown> } & Record<string, unknown>) {
    const detail = message?.detail ?? message
    if (detail && typeof detail === 'object' && 'breadcrumbs' in detail) {
      lastPosted = detail as typeof lastPosted
      breadcrumbs.receive(detail)
    }
  }

  return { stateChangeAdapter, onMessage }
}
