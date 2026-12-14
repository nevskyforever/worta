import { onBeforeUnmount, onMounted, ref } from 'vue'

export const phoneLayout = '(max-width: 599px), (max-width: 959px) and (max-height: 499px) and (any-pointer: coarse)'

// Keep the narrow-window fallback for desktops. Touch tablets use their
// orientation independently of the phone-only project overview.
export const webBottomNavigation = phoneLayout
  + ', (orientation: portrait) and (any-pointer: coarse), (max-width: 61.99rem) and (not (any-pointer: coarse))'

export function useLayoutQuery(query: string) {
  const media = window.matchMedia?.(query)
  const matches = ref(!!media?.matches)
  const update = () => { matches.value = !!media?.matches }
  onMounted(() => media?.addEventListener?.('change', update))
  onBeforeUnmount(() => media?.removeEventListener?.('change', update))
  return matches
}
