<template>
  <div v-if="stories.length" class="w-full my-2">
    <div class="w-full bg-primary px-6 py-2 flex items-center cursor-pointer" @click.stop="expanded = !expanded">
      <p class="pr-4">{{ $strings.HeaderStories }}</p>
      <span class="bg-black-400 rounded-xl py-1 px-2 text-sm font-mono">{{ stories.length }}</span>
      <div class="grow" />
      <ui-btn v-if="userCanUpdate" small color="bg-primary" class="mr-2" @click.stop="editStories">{{ $strings.ButtonEditStories }}</ui-btn>
      <div class="cursor-pointer h-10 w-10 rounded-full hover:bg-black-400 flex justify-center items-center duration-500" :class="expanded ? 'transform rotate-180' : ''">
        <span class="material-symbols text-4xl">&#xe313;</span>
      </div>
    </div>
    <transition name="slide">
      <table v-show="expanded" class="text-sm tracksTable">
        <tr>
          <th class="text-left">
            <span class="px-4">{{ $strings.LabelSeries }}</span>
          </th>
          <th class="text-left">{{ $strings.LabelTitle }}</th>
          <th class="text-center">{{ $strings.LabelStart }}</th>
          <th class="text-center">{{ $strings.LabelDuration }}</th>
        </tr>
        <tr v-for="story in stories" :key="story.id">
          <td class="text-left">
            <p class="px-4">
              <nuxt-link v-if="story.series" :to="`/library/${libraryItem.libraryId}/series/${story.series.id}`" class="hover:underline">{{ story.series.name }}</nuxt-link>
              <span v-if="story.series && story.sequence" class="text-gray-400"> #{{ story.sequence }}</span>
              <span v-if="!story.series" class="text-gray-400">-</span>
            </p>
          </td>
          <td dir="auto">{{ story.title }}</td>
          <td class="font-mono text-center hover:underline cursor-pointer" @click.stop="goToTimestamp(story.startTime)">
            {{ $secondsToTimestamp(story.startTime) }}
          </td>
          <td class="font-mono text-center">
            {{ $secondsToTimestamp(Math.max(0, story.endTime - story.startTime)) }}
          </td>
        </tr>
      </table>
    </transition>
  </div>
</template>

<script>
/**
 * The stories in an anthology and where each sits in its series. Renders
 * nothing for a book that is not an anthology: marking one is done in the
 * edit modal's Chapters tab, so an empty table would be clutter on every book.
 */
export default {
  props: {
    libraryItem: {
      type: Object,
      default: () => {}
    }
  },
  data() {
    return {
      stories: [],
      expanded: true
    }
  },
  watch: {
    'libraryItem.id': {
      immediate: true,
      handler() {
        this.load()
      }
    }
  },
  computed: {
    media() {
      return this.libraryItem?.media || {}
    },
    metadata() {
      return this.media.metadata || {}
    },
    userCanUpdate() {
      return this.$store.getters['user/getUserCanUpdate']
    }
  },
  methods: {
    async load() {
      if (!this.libraryItem?.id) return
      const data = await this.$axios.$get(`/api/items/${this.libraryItem.id}/stories`).catch((error) => {
        console.error('Failed to load anthology stories', error)
        return null
      })
      this.stories = data?.stories || []
    },
    storiesUpdated(libraryItemId) {
      if (libraryItemId === this.libraryItem?.id) this.load()
    },
    editStories() {
      // Stories are edited in the Chapters tab
      this.$store.commit('showEditModalOnTab', { libraryItem: this.libraryItem, tab: 'chapters' })
    },
    goToTimestamp(time) {
      // Same flow as the chapters table: play now if this book is already
      // playing, otherwise confirm first
      const queueItem = {
        libraryItemId: this.libraryItem.id,
        libraryId: this.libraryItem.libraryId,
        episodeId: null,
        title: this.metadata.title,
        subtitle: (this.metadata.authors || []).map((au) => au.name).join(', '),
        caption: '',
        duration: this.media.duration || null,
        coverPath: this.media.coverPath || null
      }
      const play = () => this.$eventBus.$emit('play-item', { libraryItemId: this.libraryItem.id, episodeId: null, startTime: time, queueItems: [queueItem] })

      if (this.$store.getters['getIsMediaStreaming'](this.libraryItem.id)) {
        play()
      } else {
        this.$store.commit('globals/setConfirmPrompt', {
          message: `Start playback for "${this.metadata.title}" at ${this.$secondsToTimestamp(time)}?`,
          callback: (confirmed) => {
            if (confirmed) play()
          },
          type: 'yesNo'
        })
      }
    }
  },
  mounted() {
    this.$eventBus.$on('anthology-stories-updated', this.storiesUpdated)
  },
  beforeDestroy() {
    this.$eventBus.$off('anthology-stories-updated', this.storiesUpdated)
  }
}
</script>
