import { onBeforeUnmount, ref, type Ref } from 'vue';

/**
 * Reactive CSS media-query match. Call inside setup().
 * Used to render genuinely different markup per breakpoint (not just
 * restyle) — e.g. the Transfers header keeps its desktop layout untouched
 * while the phone gets a compact variant.
 */
export function useMediaQuery(query: string): Ref<boolean> {
  const mq = window.matchMedia(query);
  const matches = ref(mq.matches);
  const onChange = (e: MediaQueryListEvent): void => { matches.value = e.matches; };
  mq.addEventListener('change', onChange);
  onBeforeUnmount(() => mq.removeEventListener('change', onChange));
  return matches;
}

/** Phone / small-tablet breakpoint shared by the mobile-specific layouts. */
export function useIsMobile(): Ref<boolean> {
  return useMediaQuery('(max-width: 720px)');
}
