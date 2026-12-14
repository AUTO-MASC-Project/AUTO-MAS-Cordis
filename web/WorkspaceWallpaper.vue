<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { isVideoAsset } from './theme'

const props = defineProps<{ src: string; portrait?: string; blur: number; volume: number }>()
const portraitQuery = window.matchMedia('(orientation: portrait)')
const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
const upright = ref(portraitQuery.matches)
const still = ref(motionQuery.matches)
const player = ref<HTMLVideoElement>()
const source = computed(() => upright.value && props.portrait ? props.portrait : props.src)
const video = computed(() => isVideoAsset(source.value))

// Browsers only let a page play sound after the user has interacted with it, so the video starts silent until then.
const interacted = ref(navigator.userActivation?.hasBeenActive ?? false)
function allowSound() {
  interacted.value = true
  window.removeEventListener('pointerdown', allowSound)
  window.removeEventListener('keydown', allowSound)
}

// A hidden tab or a reduced-motion preference leaves the video on its current frame.
function sync() {
  const element = player.value
  if (!element) return
  element.volume = props.volume
  element.muted = !props.volume || !interacted.value
  if (still.value || document.visibilityState === 'hidden') element.pause()
  else void element.play().catch(() => {
    // Sound was refused after all: keep the picture moving and wait for the next interaction.
    element.muted = true
    void element.play().catch(() => {})
  })
}
function changeOrientation(event: MediaQueryListEvent) { upright.value = event.matches }
function changeMotion(event: MediaQueryListEvent) { still.value = event.matches }

watch([player, still, interacted, () => props.volume], sync, { flush: 'post' })
onMounted(() => {
  portraitQuery.addEventListener('change', changeOrientation)
  motionQuery.addEventListener('change', changeMotion)
  document.addEventListener('visibilitychange', sync)
  if (!interacted.value) {
    window.addEventListener('pointerdown', allowSound)
    window.addEventListener('keydown', allowSound)
  }
})
onUnmounted(() => {
  window.removeEventListener('pointerdown', allowSound)
  window.removeEventListener('keydown', allowSound)
  portraitQuery.removeEventListener('change', changeOrientation)
  motionQuery.removeEventListener('change', changeMotion)
  document.removeEventListener('visibilitychange', sync)
})
</script>

<template>
  <div class="workspace-wallpaper" aria-hidden="true" :style="{ '--wallpaper-blur': `${blur}px` }">
    <video v-if="video" ref="player" :key="source" :src="source" muted loop playsinline disablepictureinpicture preload="auto" />
    <img v-else :key="source" :src="source" alt="" decoding="async">
  </div>
</template>
