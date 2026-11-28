<template>
  <div v-if="hasStories" class="w-full px-4e sm:px-8e pt-8e">
    <div class="flex items-center mb-4e">
      <p class="text-1.2e font-semibold">{{ $strings.HeaderReadingOrder }}</p>
      <div class="w-6e" />
      <p class="text-0.9e text-gray-400">{{ entries.length }}</p>
    </div>
    <p class="text-0.85e text-gray-400 mb-4e">{{ $strings.MessageReadingOrderHelp }}</p>

    <ol>
      <li v-for="entry in entries" :key="entryKey(entry)" class="flex items-center w-full border rounded px-3e py-2e mb-2e" :class="entry.type === 'placeholder' ? 'border-dashed border-white/20 opacity-60' : 'border-white/10'">
        <div class="w-10e text-center shrink-0">
          <p class="text-0.9e font-mono">{{ entry.sequence ? `#${entry.sequence}` : '-' }}</p>
        </div>
        <span class="material-symbols text-1.1e text-gray-400 shrink-0 px-1e" aria-hidden="true">{{ icons[entry.type] }}</span>
        <div class="grow px-2e min-w-0">
          <template v-if="entry.type === 'placeholder'">
            <p class="text-1e truncate">{{ entry.title }}</p>
            <p v-if="entry.authorName" class="text-0.8e text-gray-400 truncate">{{ entry.authorName }}</p>
          </template>
          <template v-else>
            <nuxt-link :to="`/item/${entry.libraryItemId}`" class="text-1e truncate block hover:underline">{{ entry.title }}</nuxt-link>
            <p v-if="entry.type === 'story'" class="text-0.8e text-gray-400 truncate">{{ $getString('LabelStoryInBook', [entry.bookTitle, $secondsToTimestamp(entry.startTime)]) }}</p>
          </template>
        </div>
        <p class="text-0.75e text-gray-400 uppercase tracking-wide shrink-0 px-2e hidden sm:block">{{ entry.type === 'story' ? $strings.LabelStory : entry.type === 'placeholder' ? $strings.LabelNotInLibrary : '' }}</p>
      </li>
    </ol>
  </div>
</template>

<script>
/**
 * The series in reading order, with anthology stories at their own positions
 * between the books. Shown only when the series has stories: the bookshelf
 * above already shows books in order, and cannot hold stories, which are not
 * library items.
 */
export default {
  props: {
    seriesId: String
  },
  data() {
    return {
      entries: [],
      hasStories: false,
      icons: { book: 'book', story: 'auto_stories', placeholder: 'help_outline' }
    }
  },
  watch: {
    seriesId: {
      immediate: true,
      handler() {
        this.load()
      }
    }
  },
  methods: {
    entryKey(entry) {
      return entry.type === 'book' ? `book-${entry.libraryItemId}` : `${entry.type}-${entry.id}`
    },
    async load() {
      if (!this.seriesId) return
      const data = await this.$axios.$get(`/api/series/${this.seriesId}/reading-order`).catch((error) => {
        console.error('Failed to load series reading order', error)
        return null
      })
      this.entries = data?.entries || []
      this.hasStories = !!data?.hasStories
    }
  },
  mounted() {
    // Story or placeholder edits change the order
    this.$eventBus.$on('anthology-stories-updated', this.load)
    this.$eventBus.$on('series-placeholders-updated', this.load)
  },
  beforeDestroy() {
    this.$eventBus.$off('anthology-stories-updated', this.load)
    this.$eventBus.$off('series-placeholders-updated', this.load)
  }
}
</script>
