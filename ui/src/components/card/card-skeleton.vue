<template>
  <!-- placeholder of a card-shell while a list loads: same frame, a title, two body lines and the footer -->
  <v-card class="w-100 h-100 d-flex flex-column">
    <v-skeleton-loader
      type="heading, text, text"
      class="df-card-skeleton flex-grow-1 align-content-start px-2 pt-2 pb-3"
    />
    <v-divider />
    <div class="d-flex justify-space-between pa-2">
      <v-skeleton-loader
        type="text"
        width="35%"
        class="df-card-skeleton"
      />
      <v-skeleton-loader
        type="text"
        width="25%"
        class="df-card-skeleton"
      />
    </div>
  </v-card>
</template>

<style>
.df-card-skeleton { background: transparent !important; }
.df-card-skeleton .v-skeleton-loader__heading { margin: 2px 0 20px; height: 20px; max-width: 70%; }
.df-card-skeleton .v-skeleton-loader__text { margin: 6px 0; height: 12px; }
.df-card-skeleton .v-skeleton-loader__text:last-child { max-width: 50%; }
</style>
