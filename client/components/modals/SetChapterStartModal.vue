<template>
  <modals-modal v-model="show" name="set-chapter-start" :width="600" :height="'unset'" :processing="saving">
    <template #outer>
      <div class="absolute top-0 left-0 p-5 w-2/3 overflow-hidden">
        <p class="text-2xl md:text-3xl text-white truncate">{{ $strings.HeaderSetChapterStart }}</p>
      </div>
    </template>
    <div class="w-full rounded-lg bg-bg box-shadow-md overflow-hidden">
      <div class="px-6 pt-4 pb-3 border-b border-white/10">
        <p class="text-sm text-gray-300">{{ $getString('MessageSetChapterStartHelp', [$secondsToTimestamp(capturedTime, true)]) }}</p>
        <div v-if="lastChange" class="flex items-center mt-3 bg-success/15 rounded px-3 py-2">
          <p class="text-sm grow">{{ lastChange.message }}</p>
          <ui-btn small color="bg-primary" :disabled="saving" @click="undo">{{ $strings.ButtonUndo }}</ui-btn>
        </div>
      </div>
      <div ref="container" class="overflow-y-auto overflow-x-hidden" style="max-height: 60vh">
        <template v-for="row in rows">
          <button :key="row.chapter.id" :id="`set-chapter-row-${row.chapter.id}`" type="button" class="w-full flex items-center px-6 py-3 text-left relative" :class="row.disabledReason ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer hover:bg-primary/20'" :disabled="!!row.disabledReason || saving" :title="row.disabledReason || ''" @click="apply(row)">
            <div class="min-w-0 grow">
              <p class="truncate text-sm md:text-base">{{ row.chapter.title }}</p>
              <p v-if="row.disabledReason" class="text-xs text-gray-400 truncate">{{ row.disabledReason }}</p>
            </div>
            <span class="font-mono text-xs sm:text-sm text-gray-300 pl-2 whitespace-nowrap shrink-0">{{ $secondsToTimestamp(row.chapter.start) }}</span>
            <span v-if="!row.disabledReason" class="font-mono text-xs sm:text-sm pl-3 whitespace-nowrap w-20 shrink-0 text-right" :class="row.delta > 0 ? 'text-warning' : 'text-info'">{{ formatDelta(row.delta) }}</span>
            <span v-else class="w-20 shrink-0 pl-3" />
            <div v-show="row.chapter.id === currentChapterId" class="w-0.5 h-full absolute top-0 left-0 bg-yellow-400" />
          </button>
        </template>
      </div>
    </div>
  </modals-modal>
</template>

<script>
/**
 * Picks a chapter to start at the time the player's "set chapter start"
 * button was pressed. The server moves that chapter and every later one by
 * the same amount (see server/utils/chapterShift.js); the rules here only
 * mirror the server's, to grey out choices it would refuse.
 */
export default {
  props: {
    value: Boolean,
    chapters: {
      type: Array,
      default: () => []
    },
    /** Playback time in seconds when the button was pressed */
    capturedTime: {
      type: Number,
      default: 0
    },
    currentChapter: {
      type: Object,
      default: () => null
    },
    libraryItemId: String
  },
  data() {
    return {
      saving: false,
      lastChange: null
    }
  },
  watch: {
    value(isOpen) {
      if (isOpen) {
        this.lastChange = null
        this.$nextTick(this.scrollToCurrentChapter)
      }
    }
  },
  computed: {
    show: {
      get() {
        return this.value
      },
      set(val) {
        this.$emit('input', val)
      }
    },
    currentChapterId() {
      return this.currentChapter ? this.currentChapter.id : null
    },
    rows() {
      const chapters = this.chapters
      const bookEnd = chapters.length ? chapters[chapters.length - 1].end : 0
      return chapters.map((chapter, index) => {
        const delta = Math.round((this.capturedTime - chapter.start) * 1000) / 1000
        let disabledReason = ''
        if (index === 0) {
          disabledReason = this.$strings.MessageSetChapterStartFirst
        } else if (this.capturedTime <= chapters[index - 1].start) {
          disabledReason = this.$getString('MessageSetChapterStartBeforePrevious', [chapters[index - 1].title])
        } else if (chapters[chapters.length - 1].start + delta >= bookEnd) {
          disabledReason = this.$strings.MessageSetChapterStartPastEnd
        } else if (delta === 0) {
          disabledReason = this.$strings.MessageSetChapterStartAlready
        }
        return { chapter, index, delta, disabledReason }
      })
    }
  },
  methods: {
    formatDelta(delta) {
      const sign = delta > 0 ? '+' : '-'
      const abs = Math.abs(delta)
      if (abs < 60) return `${sign}${abs.toFixed(abs < 10 ? 1 : 0)}s`
      return `${sign}${this.$secondsToTimestamp(abs)}`
    },
    scrollToCurrentChapter() {
      if (this.currentChapterId === null || !this.$refs.container) return
      const el = document.getElementById(`set-chapter-row-${this.currentChapterId}`)
      if (el) this.$refs.container.scrollTo({ top: el.offsetTop - this.$refs.container.clientHeight / 2 })
    },
    async apply(row) {
      if (row.disabledReason || this.saving) return
      this.saving = true
      try {
        const data = await this.$axios.$post(`/api/items/${this.libraryItemId}/chapters/shift`, { index: row.index, start: this.capturedTime })
        this.lastChange = {
          previousChapters: data.previousChapters,
          message: this.$getString('ToastChapterStartSet', [row.chapter.title, this.$secondsToTimestamp(this.capturedTime, true), this.formatDelta(data.delta)])
        }
        // The player's chapters update from the item_updated socket event
      } catch (error) {
        // A 400 carries the server's reason
        const message = typeof error.response?.data === 'string' && error.response.data ? error.response.data : this.$strings.ToastChapterStartSetFailed
        this.$toast.error(message)
      }
      this.saving = false
    },
    async undo() {
      if (!this.lastChange || this.saving) return
      this.saving = true
      try {
        await this.$axios.$post(`/api/items/${this.libraryItemId}/chapters`, { chapters: this.lastChange.previousChapters })
        this.lastChange = null
        this.$toast.success(this.$strings.ToastChapterStartUndone)
      } catch (error) {
        console.error('Failed to undo chapter change', error)
        this.$toast.error(this.$strings.ToastChapterStartSetFailed)
      }
      this.saving = false
    }
  }
}
</script>
