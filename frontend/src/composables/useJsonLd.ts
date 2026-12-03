import { onBeforeUnmount, onMounted } from 'vue';

// Injects a JSON-LD block into <head> for the lifetime of the component.
// Client-side injection is enough: Googlebot executes JS, and the prerender
// step (scripts/prerender.mjs) snapshots the DOM after mount, so the static
// HTML shipped to non-JS crawlers contains the block too.
export function useJsonLd(data: object): void {
  let el: HTMLScriptElement | null = null;
  onMounted(() => {
    el = document.createElement('script');
    el.type = 'application/ld+json';
    el.textContent = JSON.stringify(data);
    document.head.appendChild(el);
  });
  onBeforeUnmount(() => {
    el?.remove();
    el = null;
  });
}
