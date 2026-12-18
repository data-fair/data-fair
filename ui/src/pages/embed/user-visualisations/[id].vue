<template>
  <div
    v-if="application"
    data-iframe-height
  >
    <!-- Header: back, title, sharing, deletion -->
    <div
      ref="header"
      class="pb-2"
    >
      <div class="d-flex align-center flex-wrap ga-2 px-4 pt-2">
        <v-btn
          :to="`/embed/user-visualisations?site=${encodeURIComponent(application.originSite ?? '')}`"
          :prepend-icon="mdiArrowLeft"
          variant="text"
        >
          {{ t('back') }}
        </v-btn>
        <v-text-field
          v-model="title"
          :label="t('title')"
          variant="outlined"
          density="compact"
          style="max-width:400px;"
          hide-details
          @blur="saveTitle.execute()"
          @keyup.enter="saveTitle.execute()"
        />
        <v-spacer />
        <v-btn-toggle
          :model-value="sharing"
          density="compact"
          variant="outlined"
          divided
          mandatory
          @update:model-value="share.execute($event)"
        >
          <v-btn
            :prepend-icon="mdiLock"
            value="private"
          >
            {{ t('sharing.private') }}
          </v-btn>
          <v-btn
            :prepend-icon="mdiAccountGroup"
            value="users"
          >
            {{ t('sharing.users') }}
          </v-btn>
          <v-btn
            :prepend-icon="mdiEarth"
            value="public"
          >
            {{ t('sharing.public') }}
          </v-btn>
        </v-btn-toggle>
        <v-btn
          :href="publicPageUrl"
          :prepend-icon="mdiOpenInNew"
          target="_top"
          variant="tonal"
        >
          {{ t('open') }}
        </v-btn>
        <confirm-menu
          :label="t('deleteBtn')"
          :title="t('delete')"
          :text="t('deleteText')"
          :btn-props="{ color: 'warning', variant: 'tonal', prependIcon: mdiDelete }"
          alert="warning"
          yes-color="warning"
          variant="menu"
          @confirm="remove.execute()"
        />
      </div>
      <v-alert
        v-if="sharing !== 'private'"
        type="info"
        variant="tonal"
        density="compact"
        class="mx-4 mt-2"
      >
        {{ t('sharedAlert.' + sharing) }} <a
          :href="publicPageUrl"
          target="_top"
        >{{ publicPageUrl }}</a>
      </v-alert>
      <v-alert
        v-if="application.status === 'error' && String(application.errorMessage).startsWith('datasetUnavailable')"
        :text="t('unavailable')"
        type="error"
        variant="tonal"
        density="compact"
        class="mx-4 mt-2"
      />
    </div>
    <application-config :top-offset="headerHeight" />
  </div>
</template>

<i18n lang="yaml">
en:
  back: My visualisations
  deleteBtn: Delete
  title: Title
  open: Open
  delete: Delete this visualisation
  deleteText: The visualisation and its sharing links will be deleted.
  unavailable: A dataset this visualisation uses is no longer available on the portal. Choose another one.
  sharing:
    private: Private
    users: Logged-in users
    public: Public link
  sharedAlert:
    users: "Visible by the users logged in on the portal, at this address:"
    public: "Visible by anyone with the link:"
fr:
  back: Mes visualisations
  deleteBtn: Supprimer
  title: Titre
  open: Ouvrir
  delete: Supprimer cette visualisation
  deleteText: La visualisation et ses liens de partage seront supprimés.
  unavailable: Un jeu de données utilisé par cette visualisation n'est plus disponible sur le portail. Choisissez-en un autre.
  sharing:
    private: Privée
    users: Utilisateurs connectés
    public: Lien public
  sharedAlert:
    users: "Visible par les utilisateurs connectés au portail, à cette adresse :"
    public: "Visible par toute personne disposant du lien :"
</i18n>

<script setup lang="ts">
import { mdiAccountGroup, mdiArrowLeft, mdiDelete, mdiEarth, mdiLock, mdiOpenInNew } from '@mdi/js'
import { useElementSize } from '@vueuse/core'
import { provideApplicationStore } from '~/composables/application/application-store'

const { t } = useI18n()
const route = useRoute<'/embed/user-visualisations/[id]'>()
const router = useRouter()

const { application, patch, permissions, permissionsFetch, savePermissions, remove: removeApplication } = provideApplicationStore(route.params.id)
permissionsFetch.refresh()

const header = useTemplateRef('header')
const { height: headerHeight } = useElementSize(header)

const title = ref('')
watch(application, () => { if (application.value && !title.value) title.value = application.value.title }, { immediate: true })

const publicPageUrl = computed(() => `${$siteUrl}/visualisations/${route.params.id}`)

// no list class: a shared visualisation is reached by its link, it appears in no listing
const readClasses = ['read']
const sharing = computed(() => {
  if (permissions.value?.some(p => !p.type && !p.id)) return 'public'
  if (permissions.value?.some(p => p.type === 'user' && p.id === '*')) return 'users'
  return 'private'
})

const share = useAsyncAction(async (value: string) => {
  const perms = value === 'public'
    ? [{ classes: readClasses }]
    : value === 'users' ? [{ type: 'user', id: '*', classes: readClasses }] : []
  await savePermissions(perms as any)
  await permissionsFetch.refresh()
})

const saveTitle = useAsyncAction(async () => {
  if (!title.value || title.value === application.value?.title) return
  await patch({ title: title.value })
})

const remove = useAsyncAction(async () => {
  const site = application.value?.originSite ?? ''
  await removeApplication()
  await router.push(`/embed/user-visualisations?site=${encodeURIComponent(site)}`)
})
</script>
