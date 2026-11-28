<template>
  <div class="w-full">
    <div class="w-full bg-primary px-6 py-2 flex items-center">
      <p class="pr-4">{{ $strings.HeaderStories }}</p>
      <span v-if="drafts.length" class="bg-black-400 rounded-xl py-1 px-2 text-sm font-mono">{{ drafts.length }}</span>
    </div>

    <div class="px-2 py-4">
      <div v-if="!loaded" class="flex justify-center py-4"><widgets-loading-spinner /></div>
      <template v-else>
        <ui-checkbox v-model="isAnthology" :label="$strings.LabelBookIsAnthology" checkbox-bg="primary" border-color="gray-600" label-class="pl-2 text-base" @input="anthologyToggled" />
        <p class="text-gray-400 text-sm mt-2 mb-4">{{ $strings.MessageAnthologyStoriesHelp }}</p>

        <template v-if="isAnthology">
          <div v-for="draft in drafts" :key="draft.key" class="border border-white/10 rounded-md p-3 mb-3">
            <div class="flex items-end -mx-1">
              <div class="grow min-w-0 px-1 mb-2">
                <ui-text-input-with-label v-model="draft.title" :label="$strings.LabelTitle" />
              </div>
              <div class="shrink-0 px-1 mb-2">
                <ui-icon-btn icon="delete" borderless :size="9" icon-font-size="1.25rem" :aria-label="$strings.ButtonRemove" @click="removeStory(draft)" />
              </div>
            </div>
            <div class="flex flex-wrap -mx-1">
              <div class="w-full sm:w-1/2 px-1 mb-2">
                <ui-dropdown :value="startValue(draft)" :label="$strings.LabelFirstChapter" :items="startItems(draft)" menu-max-height="260px" @input="(v) => startChanged(draft, v)" />
              </div>
              <div class="w-full sm:w-1/2 px-1 mb-2">
                <ui-dropdown :value="endValue(draft)" :label="$strings.LabelLastChapter" :items="endItems(draft)" menu-max-height="260px" @input="(v) => endChanged(draft, v)" />
              </div>
            </div>
            <div class="flex flex-wrap -mx-1">
              <div class="w-full sm:w-2/3 px-1 mb-1">
                <ui-input-dropdown v-model="draft.seriesName" :label="$strings.LabelSeries" :items="seriesNames" />
              </div>
              <div class="w-full sm:w-1/3 px-1 mb-1">
                <ui-text-input-with-label v-model="draft.sequence" :label="$strings.LabelSequence" />
              </div>
            </div>
          </div>
          <ui-btn small color="bg-primary" @click="addStory">{{ $strings.ButtonAddStory }}</ui-btn>
        </template>

        <div class="flex justify-end pt-4">
          <ui-btn small color="bg-primary" class="mr-2" :disabled="!hasChanges || saving" @click="discard">{{ $strings.ButtonReset }}</ui-btn>
          <ui-btn small color="bg-success" :loading="saving" :disabled="!hasChanges" @click="save">{{ $strings.ButtonSave }}</ui-btn>
        </div>
      </template>
    </div>
  </div>
</template>

<script>
// Chapter boundaries and stored story times come from separate probes, so match loosely
const TIME_TOLERANCE = 0.5
const CUSTOM_TIME = 'custom'

let draftKeyCounter = 0

/**
 * Marks a book as an anthology and places its stories in series. Each story
 * is a range of chapters with its own series position, so Tales From The
 * Folly can hold one story at Rivers of London 2.5 and another at 4.5.
 *
 * Shown in the edit modal's Chapters tab rather than as a tab of its own:
 * stories are ranges of chapters, and the modal's fixed-width tab row has no
 * room for another tab.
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
      loaded: false,
      saving: false,
      isAnthology: false,
      drafts: [],
      baseline: '[]'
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
    chapters() {
      return this.libraryItem?.media?.chapters || []
    },
    seriesNames() {
      const filterData = this.$store.state.libraries.filterData || {}
      return (filterData.series || []).map((se) => se.name)
    },
    hasChanges() {
      return this.loaded && this.serialize(this.drafts) !== this.baseline
    }
  },
  methods: {
    toDraft(story) {
      return {
        key: `story-${++draftKeyCounter}`,
        title: story.title,
        startTime: story.startTime,
        endTime: story.endTime,
        seriesName: story.series?.name || '',
        sequence: story.sequence || ''
      }
    },
    toInput(draft) {
      return {
        title: (draft.title || '').trim(),
        startTime: draft.startTime,
        endTime: draft.endTime,
        seriesName: (draft.seriesName || '').trim(),
        sequence: (draft.sequence || '').trim()
      }
    },
    serialize(drafts) {
      return JSON.stringify(drafts.map(this.toInput))
    },
    applyStories(stories) {
      this.drafts = stories.map(this.toDraft)
      this.baseline = this.serialize(this.drafts)
      this.isAnthology = this.drafts.length > 0
    },
    async load() {
      if (!this.libraryItem?.id) return
      this.loaded = false
      const data = await this.$axios.$get(`/api/items/${this.libraryItem.id}/stories`).catch((error) => {
        console.error('Failed to load anthology stories', error)
        return null
      })
      this.applyStories(data?.stories || [])
      this.loaded = true
    },
    startIndex(draft) {
      return this.chapters.findIndex((c) => Math.abs(c.start - draft.startTime) <= TIME_TOLERANCE)
    },
    endIndex(draft) {
      return this.chapters.findIndex((c) => Math.abs(c.end - draft.endTime) <= TIME_TOLERANCE)
    },
    startValue(draft) {
      const index = this.startIndex(draft)
      return index < 0 ? CUSTOM_TIME : index
    },
    endValue(draft) {
      const index = this.endIndex(draft)
      return index < 0 ? CUSTOM_TIME : index
    },
    // Times that no longer fall on a chapter boundary (the chapters were
    // edited after the story was marked) are kept, and shown as such
    startItems(draft) {
      const items = this.chapters.map((c, index) => ({ text: c.title, subtext: this.$secondsToTimestamp(c.start), value: index }))
      if (this.startIndex(draft) < 0) items.unshift({ text: this.$getString('LabelCustomTime', [this.$secondsToTimestamp(draft.startTime)]), value: CUSTOM_TIME })
      return items
    },
    endItems(draft) {
      const start = this.startIndex(draft)
      const items = this.chapters.map((c, index) => ({ text: c.title, subtext: this.$secondsToTimestamp(c.end), value: index })).filter((item) => start < 0 || item.value >= start)
      if (this.endIndex(draft) < 0) items.unshift({ text: this.$getString('LabelCustomTime', [this.$secondsToTimestamp(draft.endTime)]), value: CUSTOM_TIME })
      return items
    },
    startChanged(draft, value) {
      if (value === CUSTOM_TIME) return
      const chapter = this.chapters[Number(value)]
      if (!chapter) return
      // A title still named after its first chapter follows it; one the user typed is kept
      const previousTitle = this.chapters[this.startIndex(draft)]?.title
      if (!(draft.title || '').trim() || draft.title === previousTitle) draft.title = chapter.title
      // Keep the range valid: a start past the current end pulls the end along
      if (draft.endTime <= chapter.start + TIME_TOLERANCE) draft.endTime = chapter.end
      draft.startTime = chapter.start
    },
    endChanged(draft, value) {
      if (value === CUSTOM_TIME) return
      const chapter = this.chapters[Number(value)]
      if (chapter) draft.endTime = chapter.end
    },
    addStory() {
      // Start where the last story left off, which is how anthologies run
      const last = this.drafts[this.drafts.length - 1]
      const lastEnd = last ? this.endIndex(last) : -1
      const chapter = this.chapters[lastEnd + 1] || this.chapters[0]
      if (!chapter) return
      this.drafts.push({
        key: `story-${++draftKeyCounter}`,
        title: chapter.title,
        startTime: chapter.start,
        endTime: chapter.end,
        seriesName: last ? last.seriesName : '',
        sequence: ''
      })
    },
    removeStory(draft) {
      this.drafts = this.drafts.filter((d) => d.key !== draft.key)
    },
    anthologyToggled(value) {
      if (!value) this.drafts = []
      else if (!this.drafts.length) this.addStory()
    },
    discard() {
      this.applyStories(JSON.parse(this.baseline).map((input) => ({ ...input, series: input.seriesName ? { name: input.seriesName } : null })))
    },
    async save() {
      if (this.drafts.some((d) => !(d.title || '').trim())) {
        this.$toast.error(this.$strings.ToastTitleRequired)
        return
      }
      this.saving = true
      try {
        const data = await this.$axios.$patch(`/api/items/${this.libraryItem.id}/stories`, { stories: this.drafts.map(this.toInput) })
        this.applyStories(data.stories || [])
        this.$toast.success(this.$strings.ToastStoriesSaved)
        // The book page and series page reload their stories on this
        this.$eventBus.$emit('anthology-stories-updated', this.libraryItem.id)
        // A story can name a new series; pick it up for the series lists
        // (only for the current library: fetch also switches the current one)
        if (this.libraryItem.libraryId === this.$store.state.libraries.currentLibraryId) {
          this.$store.dispatch('libraries/fetch', this.libraryItem.libraryId)
        }
      } catch (error) {
        // A 400 carries the reason, such as which stories overlap
        const message = typeof error.response?.data === 'string' && error.response.data ? error.response.data : this.$strings.ToastStoriesSaveFailed
        this.$toast.error(message)
      }
      this.saving = false
    }
  }
}
</script>
