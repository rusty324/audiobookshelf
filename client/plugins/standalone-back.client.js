import Vue from 'vue'

/**
 * Back navigation for the app when it runs from the iPhone/iPad Home Screen.
 *
 * Added to the Home Screen, the site opens full screen (apple-mobile-web-app-
 * capable, manifest display: standalone) with no Safari toolbar, so there is
 * no back button and no swipe-back gesture. The app bar shows its own back
 * button in that mode only, and only when there is somewhere to go back to.
 *
 * "Somewhere to go back to" is counted rather than read: browsers do not
 * expose a history index. Every history.pushState is a step forward, a
 * popstate is a step back (with no forward button in standalone mode, it
 * cannot be a step forward), and replaceState is neither.
 */

function detectStandaloneTouch() {
  if (typeof window === 'undefined') return false
  const standalone = window.navigator.standalone === true || window.matchMedia?.('(display-mode: standalone)').matches
  // A desktop browser can install the site as a standalone app too; it has its own navigation
  const touch = window.matchMedia?.('(pointer: coarse)').matches
  return !!standalone && !!touch
}

const state = Vue.observable({
  isStandalone: detectStandaloneTouch(),
  depth: 0
})

if (typeof window !== 'undefined') {
  const originalPushState = window.history.pushState
  window.history.pushState = function (...args) {
    const result = originalPushState.apply(this, args)
    state.depth++
    return result
  }
  window.addEventListener('popstate', () => {
    state.depth = Math.max(0, state.depth - 1)
  })
}

Vue.prototype.$standaloneBack = {
  get visible() {
    return state.isStandalone && state.depth > 0
  },
  back() {
    window.history.back()
  }
}
