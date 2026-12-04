<template>
  <!-- wraps the field it explains, help beside it at the top like the agent buttons -->
  <div class="d-flex align-start flex-grow-1">
    <slot />
    <!-- same look and behaviour as the help messages of vjsf forms -->
    <v-menu
      v-if="text"
      v-model="show"
      :location="location"
      :close-on-content-click="false"
      offset="4"
      max-width="400"
    >
      <template #activator="{ props }">
        <v-btn
          v-bind="{ ...props, ...$attrs }"
          :icon="mdiInformationSymbol"
          :size="small ? 20 : 28"
          :title="show ? '' : t('showHelp')"
          class="ml-1"
          color="info"
          density="compact"
          variant="flat"
        />
      </template>
      <v-alert
        color="info"
        density="comfortable"
      >
        {{ text }}
      </v-alert>
    </v-menu>
  </div>
</template>

<i18n lang="yaml">
en:
  showHelp: Show help
fr:
  showHelp: Afficher l'aide
</i18n>

<script setup lang="ts">
import { mdiInformationSymbol } from '@mdi/js'

// class and style go to the button, not to the menu overlay
defineOptions({ inheritAttrs: false })

withDefaults(defineProps<{
  small?: boolean
  location?: 'top end' | 'top start' | 'bottom end' | 'bottom start' | 'start' | 'end'
  text?: string
}>(), {
  small: false,
  location: 'top end',
})

const { t } = useI18n()
const show = ref(false)
</script>
