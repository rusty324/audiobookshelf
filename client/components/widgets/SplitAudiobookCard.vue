<template>
  <div class="w-full">
    <!-- Book can't be split (several files, mp3, ...) -->
    <widgets-alert v-if="unsplittableReason" type="warning" class="mb-4">
      <p>{{ unsplittableReason }}</p>
    </widgets-alert>

    <template v-else>
      <div class="flex flex-wrap items-end -mx-2 mb-2">
        <div class="w-full sm:w-72 px-2 mb-2">
          <p class="text-sm font-semibold mb-1">{{ $strings.LabelSplitPreset }}</p>
          <ui-dropdown v-model="preset" :items="presetItems" :disabled="isRunning" small @input="presetChanged" />
        </div>
        <template v-if="preset === 'custom'">
          <div class="w-full sm:w-56 px-2 mb-2">
            <p class="text-sm font-semibold mb-1">{{ $strings.LabelSplitBy }}</p>
            <ui-dropdown v-model="customMode" :items="modeItems" :disabled="isRunning" small @input="schedulePlan" />
          </div>
          <div class="w-32 px-2 mb-2">
            <ui-text-input v-model="customValue" type="number" :min="customMode === 'count' ? 2 : 1" :disabled="isRunning" @input="schedulePlan" />
          </div>
        </template>
      </div>

      <div v-if="usesMergeToggles" class="mb-4 space-y-3">
        <div>
          <div class="flex items-center">
            <ui-toggle-switch v-model="mergeMatter" :disabled="isRunning" :label="$strings.LabelSplitMergeMatter" @input="schedulePlan" />
            <p class="pl-3 text-sm">{{ $strings.LabelSplitMergeMatter }}</p>
          </div>
          <p class="text-xs text-gray-400 mt-1 ml-12">{{ $strings.LabelSplitMergeMatterHelp }}</p>
        </div>
        <div>
          <div class="flex items-center">
            <ui-toggle-switch v-model="mergeShortChapters" :disabled="isRunning" :label="$strings.LabelSplitMergeShortChapters" @input="schedulePlan" />
            <p class="pl-3 text-sm">{{ $strings.LabelSplitMergeShortChapters }}</p>
          </div>
          <p class="text-xs text-gray-400 mt-1 ml-12">{{ $strings.LabelSplitMergeShortChaptersHelp }}</p>
        </div>
      </div>
      <div v-else class="mb-4">
        <div class="flex items-center">
          <ui-toggle-switch v-model="snapToChapters" :disabled="isRunning" :label="$strings.LabelSplitSnapToChapters" @input="schedulePlan" />
          <p class="pl-3 text-sm">{{ $strings.LabelSplitSnapToChapters }}</p>
        </div>
        <p class="text-xs text-gray-400 mt-1 ml-12">{{ $strings.LabelSplitSnapToChaptersHelp }}</p>
      </div>

      <!-- Start / progress / result -->
      <div class="w-full flex items-center justify-end mb-4">
        <p v-if="taskFailed" class="text-error font-semibold grow">{{ $strings.MessageSplitFailed }} {{ splitTask.error }}</p>
        <p v-else-if="taskFinished" class="text-success font-semibold grow">{{ $strings.MessageSplitFinished }}</p>
        <ui-btn v-if="isRunning" color="bg-error" :loading="isCanceling" class="mr-2" @click.stop="cancelSplit">{{ $strings.ButtonCancelSplit }}</ui-btn>
        <ui-btn color="bg-primary" :loading="isRunning || isStarting" :progress="isRunning ? progress : null" :disabled="!plan || !!planError" @click.stop="startSplit">{{ $strings.ButtonStartSplit }}</ui-btn>
      </div>

      <!-- Preview -->
      <p v-if="planError" class="text-warning mb-4">{{ planError }}</p>
      <div v-else-if="plan" class="mb-6">
        <p class="text-sm mb-1">{{ $getString('MessageSplitPreview', [plan.parts.length]) }}</p>
        <div class="border border-white/10 max-h-72 overflow-y-auto">
          <table class="w-full text-xs sm:text-sm">
            <thead class="bg-primary/25 text-left text-gray-200 uppercase text-xs">
              <tr>
                <th class="px-2 py-1 w-10">#</th>
                <th class="px-2 py-1 w-20">{{ $strings.LabelStart }}</th>
                <th class="px-2 py-1 w-20">{{ $strings.LabelDuration }}</th>
                <th class="px-2 py-1 w-20 hidden sm:table-cell">{{ $strings.LabelSplitEstimatedSize }}</th>
                <th class="px-2 py-1">{{ $strings.LabelSplitChaptersInFile }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="part in plan.parts" :key="part.index" :class="part.index % 2 === 0 ? 'bg-primary/10' : ''">
                <td class="px-2 py-1">{{ part.index }}</td>
                <td class="px-2 py-1 font-mono">{{ $secondsToTimestamp(part.start) }}</td>
                <td class="px-2 py-1 font-mono">{{ $secondsToTimestamp(part.duration) }}</td>
                <td class="px-2 py-1 hidden sm:table-cell">{{ $bytesPretty(part.estimatedSize, 1) }}</td>
                <td class="px-2 py-1 truncate max-w-0" :title="part.chapters.join(', ')">{{ part.chapters.join(', ') }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </template>

    <!-- Zips ready to download -->
    <p class="font-semibold mb-2">{{ $strings.HeaderSplitDownloads }}</p>
    <p v-if="!splits.length" class="text-sm text-gray-400 mb-4">{{ $strings.MessageSplitNoDownloads }}</p>
    <div v-for="split in splits" :key="split.id" class="flex items-center border border-white/10 rounded-md px-3 py-2 mb-2">
      <span class="material-symbols text-2xl text-gray-300 mr-3">folder_zip</span>
      <div class="grow min-w-0">
        <p class="truncate text-sm">{{ split.zipFilename }}</p>
        <p class="text-xs text-gray-400">{{ split.parts.length }} × m4b · {{ $bytesPretty(split.zipSize, 1) }} · {{ $getString('LabelSplitExpires', [$formatDatetime(split.expiresAt, dateFormat, timeFormat)]) }}</p>
      </div>
      <ui-btn small color="bg-primary" class="ml-2" @click.stop="downloadSplit(split)">{{ $strings.LabelDownload }}</ui-btn>
      <ui-icon-btn icon="delete" :size="8" bg-color="bg-error" class="ml-2" :aria-label="$strings.ButtonDelete" @click.stop="deleteSplit(split)" />
    </div>

    <div class="mt-4 text-sm text-gray-200 space-y-2">
      <div class="flex items-start">
        <span class="material-symbols text-base text-warning pt-0.5">star</span>
        <p class="ml-2">{{ $strings.MessageSplitLibraryUnchanged }}</p>
      </div>
      <div class="flex items-start">
        <span class="material-symbols text-base text-warning pt-0.5">star</span>
        <p class="ml-2">{{ $strings.MessageSplitKeptForAWeek }}</p>
      </div>
      <div class="flex items-start">
        <span class="material-symbols text-base text-warning pt-0.5">star</span>
        <p class="ml-2">{{ $strings.MessageSplitReadme }}</p>
      </div>
      <div class="flex items-start">
        <span class="material-symbols text-base text-warning pt-0.5">star</span>
        <p class="ml-2">{{ $strings.MessageSplitDiskSpace }}</p>
      </div>
    </div>
  </div>
</template>

<script>
/**
 * Fork: split a single-file audiobook into a zip of smaller m4b files.
 * The server does the work (SplitManager); this picks the options, previews
 * where it would cut, and lists the zips that are ready.
 */
const MB = 1024 * 1024
const PRESETS = {
  chapters: { mode: 'chapters', value: null, snap: false },
  // Anthologies only
  stories: { mode: 'stories', value: null, snap: false },
  'chapters-by-story': { mode: 'chapters', value: null, snap: false, groupByStory: true },
  'audio-cd': { mode: 'duration', value: 80 * 60, snap: true },
  'data-cd': { mode: 'size', value: 700 * MB, snap: true },
  'one-hour': { mode: 'duration', value: 60 * 60, snap: true },
  'two-hours': { mode: 'duration', value: 120 * 60, snap: true }
}

export default {
  props: {
    libraryItemId: { type: String, required: true }
  },
  data() {
    return {
      preset: 'chapters',
      customMode: 'count',
      customValue: '4',
      snapToChapters: true,
      mergeMatter: true,
      mergeShortChapters: true,
      unsplittableReason: null,
      storyCount: 0,
      plan: null,
      planError: null,
      planTimeout: null,
      splits: [],
      isStarting: false,
      isCanceling: false
    }
  },
  computed: {
    presetItems() {
      const storyPresets = this.storyCount
        ? [
            { value: 'stories', text: this.$strings.LabelSplitPresetStories },
            { value: 'chapters-by-story', text: this.$strings.LabelSplitPresetChaptersByStory }
          ]
        : []
      return [
        { value: 'chapters', text: this.$strings.LabelSplitPresetChapters },
        ...storyPresets,
        { value: 'audio-cd', text: this.$strings.LabelSplitPresetAudioCd },
        { value: 'data-cd', text: this.$strings.LabelSplitPresetDataCd },
        { value: 'one-hour', text: this.$strings.LabelSplitPresetOneHour },
        { value: 'two-hours', text: this.$strings.LabelSplitPresetTwoHours },
        { value: 'custom', text: this.$strings.LabelSplitPresetCustom }
      ]
    },
    modeItems() {
      return [{ value: 'count', text: this.$strings.LabelSplitModeCount }, { value: 'duration', text: this.$strings.LabelSplitModeDuration }, { value: 'size', text: this.$strings.LabelSplitModeSize }, { value: 'chapters', text: this.$strings.LabelSplitPresetChapters }, ...(this.storyCount ? [{ value: 'stories', text: this.$strings.LabelSplitPresetStories }] : [])]
    },
    modeLabel() {
      return this.modeItems.find((m) => m.value === this.customMode)?.text || ''
    },
    mode() {
      return this.preset === 'custom' ? this.customMode : PRESETS[this.preset].mode
    },
    /** Value as the server takes it: a count, seconds, or bytes */
    value() {
      if (this.preset !== 'custom') return PRESETS[this.preset].value
      const n = Number(this.customValue)
      if (this.customMode === 'duration') return n * 60
      if (this.customMode === 'size') return Math.round(n * MB)
      if (this.customMode === 'count') return n
      return null
    },
    options() {
      const groupByStory = this.preset !== 'custom' && !!PRESETS[this.preset].groupByStory
      return { mode: this.mode, value: this.value, snapToChapters: this.snapToChapters, mergeMatter: this.mergeMatter, mergeShortChapters: this.mergeShortChapters, groupByStory }
    },
    /** Chapter and story splits merge matter and short chapters; the others can end on chapters */
    usesMergeToggles() {
      return this.mode === 'chapters' || this.mode === 'stories'
    },
    splitTask() {
      return this.$store.getters['tasks/getTasksByLibraryItemId'](this.libraryItemId).find((t) => t.action === 'split-audiobook') || null
    },
    isRunning() {
      return !!this.splitTask && !this.splitTask.isFinished
    },
    taskFinished() {
      return !!this.splitTask?.isFinished && !this.splitTask.isFailed
    },
    taskFailed() {
      return !!this.splitTask?.isFinished && this.splitTask.isFailed
    },
    progress() {
      return this.$store.getters['tasks/getTaskProgress'](this.libraryItemId) || '0%'
    },
    dateFormat() {
      return this.$store.getters['getServerSetting']('dateFormat')
    },
    timeFormat() {
      return this.$store.getters['getServerSetting']('timeFormat')
    }
  },
  watch: {
    isRunning(running, wasRunning) {
      // Finished: list the new zip, and the book may be splittable again
      if (wasRunning && !running) this.fetchSplits()
    }
  },
  methods: {
    presetChanged() {
      // Each preset brings its own snapping default; custom keeps what was chosen
      if (this.preset !== 'custom') this.snapToChapters = PRESETS[this.preset].snap
      this.schedulePlan()
    },
    schedulePlan() {
      clearTimeout(this.planTimeout)
      this.planTimeout = setTimeout(this.fetchPlan, 300)
    },
    async fetchSplits() {
      try {
        const data = await this.$axios.$get(`/api/tools/item/${this.libraryItemId}/splits`)
        this.unsplittableReason = data.unsplittableReason
        this.storyCount = data.storyCount || 0
        this.splits = data.splits
      } catch (error) {
        console.error('Failed to load splits', error)
      }
    },
    async fetchPlan() {
      if (this.unsplittableReason) return
      try {
        const data = await this.$axios.$post(`/api/tools/item/${this.libraryItemId}/split/plan`, this.options)
        this.plan = data.error ? null : data
        this.planError = data.error || null
      } catch (error) {
        this.plan = null
        this.planError = typeof error.response?.data === 'string' ? error.response.data : this.$strings.ToastSplitStartFailed
      }
    },
    async startSplit() {
      this.isStarting = true
      try {
        await this.$axios.$post(`/api/tools/item/${this.libraryItemId}/split`, this.options)
      } catch (error) {
        this.$toast.error(typeof error.response?.data === 'string' ? error.response.data : this.$strings.ToastSplitStartFailed)
      }
      this.isStarting = false
    },
    async cancelSplit() {
      this.isCanceling = true
      try {
        await this.$axios.$delete(`/api/tools/item/${this.libraryItemId}/split`)
      } catch (error) {
        console.error('Failed to cancel split', error)
      }
      this.isCanceling = false
    },
    downloadSplit(split) {
      const token = this.$store.getters['user/getToken']
      this.$downloadFile(`${process.env.serverUrl}/api/tools/splits/${split.id}/download?token=${token}`, split.zipFilename)
    },
    async deleteSplit(split) {
      try {
        await this.$axios.$delete(`/api/tools/splits/${split.id}`)
        this.splits = this.splits.filter((s) => s.id !== split.id)
      } catch (error) {
        console.error('Failed to delete split', error)
        this.$toast.error(this.$strings.ToastSplitDeleteFailed)
      }
    }
  },
  async mounted() {
    await this.fetchSplits()
    this.fetchPlan()
  },
  beforeDestroy() {
    clearTimeout(this.planTimeout)
  }
}
</script>
