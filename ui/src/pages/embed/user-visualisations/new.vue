<template>
  <new-application data-iframe-height />
</template>

<script setup lang="ts">
// the creation wizard of the back-office, in its portal mode (?site=)
import NewApplication from '~/pages/new-application.vue'
import { provideBreadcrumbs } from '~/composables/layout/use-breadcrumbs'

// the embed layout shows no breadcrumbs, the wizard still writes them
provideBreadcrumbs()
</script>
