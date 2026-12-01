import { computed, type ComputedRef, type Ref } from 'vue'
import { type ComposerTranslation } from 'vue-i18n'
import { usePermissions } from '~/composables/use-permissions'
import { useBinSettings, type BinSettings } from '~/composables/use-bin-settings'
import { $uiConfig, $sdUrl } from '~/context'
import {
  mdiDatabase,
  mdiDatabaseSearchOutline,
  mdiImageMultiple,
  mdiCog,
  mdiTransitConnection,
  mdiCogTransferOutline,
  mdiPackageVariantClosed,
  mdiHarddisk,
  mdiCloud,
  mdiInformation,
  mdiBriefcase,
  mdiAlert,
  mdiApps,
  mdiAccountGroup,
  mdiCardAccountDetails,
  mdiChartBar,
  mdiClipboardTextClock,
  mdiViewDashboardEdit,
  mdiPageNext,
  mdiAccountSupervisor,
  mdiMonitorDashboard,
  mdiRobotOutline,
  mdiShieldAccountOutline,
  mdiTrashCanOutline,
} from '@mdi/js'

export interface NavItem {
  to?: string
  href?: string
  icon: string
  title: string
  subtitle?: string
}

export interface NavGroup {
  key: string
  title: string
  items: NavItem[]
}

export const resolveTitle = (title: string | Record<string, string>, locale: string): string => {
  if (typeof title === 'string') return title
  return title[locale] || title.fr || Object.values(title)[0] || ''
}

export function useNavigationItems (options: { t: ComposerTranslation, locale: Ref<string>, binSettings?: BinSettings }): { navigationGroups: ComputedRef<NavGroup[]> } {
  const { t, locale } = options
  const binSettings = options.binSettings ?? useBinSettings()
  const { site, account, user, organization } = useSession()
  const { canContrib, canAdmin, canContribDep, canAdminDep } = usePermissions()

  const extraNavigationItems = computed(() => {
    const isMain = !site.value || site.value.main !== false
    return ($uiConfig.extraNavigationItems ?? []).filter((extra: any) => {
      if (extra.mainOnly && !isMain) return false
      if (!extra.can) return true
      if (extra.can === 'contrib') return canContrib.value
      if (extra.can === 'admin') return canAdmin.value
      if (extra.can === 'contribDep') return canContribDep.value
      if (extra.can === 'adminDep') return canAdminDep.value
      return false
    })
  })

  const navigationGroups = computed<NavGroup[]>(() => {
    const groups: NavGroup[] = []
    const org = organization.value

    // Content group
    const content: NavItem[] = [
      { to: '/datasets', icon: mdiDatabase, title: t('datasets') },
    ]
    if (!$uiConfig.disableApplications) {
      content.push({ to: '/applications', icon: mdiImageMultiple, title: t('applications') })
    }
    if ($uiConfig.portalsIntegration) {
      if (canContribDep.value) {
        content.push({ to: '/pages', icon: mdiViewDashboardEdit, title: t('portalPages') })
      }
      if (canAdminDep.value) {
        content.push({ to: '/reuses', icon: mdiPageNext, title: t('reuses') })
      }
    }
    groups.push({ key: 'content', title: t('group.content'), items: content })

    // Management group
    const management: NavItem[] = []
    if (account.value?.type === 'organization' && org?.role === $uiConfig.adminRole && !org?.department) {
      management.push({ to: '/organization', icon: mdiAccountGroup, title: t('org'), subtitle: account.value.name })
    }
    if (account.value?.type === 'organization' && org?.role === $uiConfig.adminRole && org?.department) {
      management.push({
        to: '/department',
        icon: mdiAccountGroup,
        title: t('dep'),
        subtitle: `${account.value.name} / ${org.departmentName || org.department}`
      })
    }
    if (canAdminDep.value) {
      management.push({ to: '/settings', icon: mdiCog, title: t('params') })
    }
    if (binSettings.active.value && canAdminDep.value && account.value?.type === 'organization') {
      management.push({ to: '/bin', icon: mdiTrashCanOutline, title: t('bin') })
    }
    if (canAdminDep.value && $uiConfig.portalsIntegration) {
      management.push({ to: '/portals', icon: mdiMonitorDashboard, title: t('portals') })
    }
    if ($uiConfig.agentsIntegration && canAdmin.value) {
      management.push({ to: '/agents-activity', icon: mdiRobotOutline, title: t('agentsActivity') })
    }
    if (management.length) groups.push({ key: 'management', title: t('group.management'), items: management })

    // Connectors group
    const connect: NavItem[] = []
    if (canAdminDep.value && $uiConfig.catalogsIntegration) {
      connect.push({ to: '/catalogs', icon: mdiTransitConnection, title: t('catalogs') })
    }
    if (canAdminDep.value && $uiConfig.processingsIntegration) {
      connect.push({ to: '/processings', icon: mdiCogTransferOutline, title: t('processings') })
    }
    if (connect.length) groups.push({ key: 'connect', title: t('group.connect'), items: connect })

    // Monitoring group
    const monitor: NavItem[] = []
    if (canAdmin.value && $uiConfig.subscriptionUrl) {
      monitor.push({ to: '/subscription', icon: mdiCardAccountDetails, title: t('subscription') })
    }
    if (canContrib.value) {
      monitor.push({ to: '/storage', icon: mdiHarddisk, title: t('storage') })
    }
    // reserved to the admins and contributors of the account, like the metrics API
    if (canContribDep.value && $uiConfig.metricsIntegration) {
      monitor.push({ to: '/metrics', icon: mdiChartBar, title: t('metrics'), subtitle: t('metricsSub') })
    }
    if (canAdmin.value && $uiConfig.eventsIntegration) {
      monitor.push({ to: '/events', icon: mdiClipboardTextClock, title: t('events') })
    }
    if (account.value?.type === 'organization' && org?.role === $uiConfig.adminRole) {
      monitor.push({ to: '/access-audit', icon: mdiShieldAccountOutline, title: t('accessAudit') })
    }
    if (monitor.length) groups.push({ key: 'monitor', title: t('group.monitor'), items: monitor })

    // Help group
    const help: NavItem[] = []
    if (canContribDep.value && $uiConfig.openapiViewerIntegration) {
      help.push({ to: '/api-doc', icon: mdiCloud, title: t('apiDoc') })
    }
    for (const docLink of ($uiConfig.extraDocLinks ?? [])) {
      help.push({ href: docLink.href, icon: docLink.icon || mdiCloud, title: resolveTitle(docLink.title, locale.value) })
    }
    if (help.length) groups.push({ key: 'help', title: t('group.help'), items: help })

    // Inject extra navigation items into their groups
    for (const extra of extraNavigationItems.value) {
      const item: NavItem = {
        to: extra.iframe ? `/extra/${extra.id}` : extra.to,
        href: extra.href,
        icon: extra.icon || mdiCloud,
        title: resolveTitle(extra.title, locale.value),
        subtitle: extra.subtitle ? resolveTitle(extra.subtitle, locale.value) : undefined
      }
      if (extra.group) {
        const group = groups.find(g => g.key === extra.group)
        if (group) {
          group.items.push(item)
          continue
        }
      }
      const contentGroup = groups.find(g => g.key === 'content')
      contentGroup?.items.push(item)
    }

    // Admin group
    if (user.value?.adminMode) {
      const admin: NavItem[] = [
        { to: '/admin/info', icon: mdiInformation, title: t('serviceInfo') },
        { to: '/remote-services', icon: mdiCloud, title: t('services') },
        { to: '/admin/owners', icon: mdiBriefcase, title: t('owners') },
        { to: '/admin/errors', icon: mdiAlert, title: t('errors') },
        { to: '/admin/elasticsearch', icon: mdiDatabaseSearchOutline, title: t('elasticsearch') },
      ]
      if ($uiConfig.agentsIntegration) {
        admin.push({ to: '/admin/agents', icon: mdiRobotOutline, title: t('agents') })
      }
      if (!$uiConfig.disableApplications) {
        admin.push({ to: '/admin/base-apps', icon: mdiApps, title: t('baseApplications') })
      }
      admin.push({ href: `${$sdUrl}/admin/users`, icon: mdiAccountSupervisor, title: t('accountsManagement') })
      if ($uiConfig.registryIntegration) {
        admin.push({ to: '/admin/registry', icon: mdiPackageVariantClosed, title: t('registry') })
      } else {
        // retro-compat with older catalogs/processings services that haven't moved their plugins management to the registry
        if ($uiConfig.catalogsIntegration) {
          admin.push({ to: '/admin/catalogs-plugins', icon: mdiTransitConnection, title: t('catalogs'), subtitle: 'Plugins' })
        }
        if ($uiConfig.processingsIntegration) {
          admin.push({ to: '/admin/processings-plugins', icon: mdiCogTransferOutline, title: t('processings'), subtitle: 'Plugins' })
        }
      }
      for (const extra of ($uiConfig.extraAdminNavigationItems ?? [])) {
        admin.push({
          to: extra.iframe ? `/admin-extra/${extra.id}` : extra.to,
          href: extra.href,
          icon: extra.icon || mdiCloud,
          title: resolveTitle(extra.title, locale.value),
          subtitle: extra.subtitle ? resolveTitle(extra.subtitle, locale.value) : undefined
        })
      }
      groups.push({ key: 'admin', title: t('group.admin'), items: admin })
    }

    return groups
  })

  return { navigationGroups }
}
