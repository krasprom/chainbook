<script setup lang="ts">
import { ref, watch, computed } from 'vue';
import { api, ApiHttpError } from '@/api/client';

interface ExplainResponse {
  content: string;
  model: string;
  cached: boolean;
  createdAt: string;
}

const props = defineProps<{
  open: boolean;
  signature: string | null;
}>();
const emit = defineEmits<{ (e: 'close'): void }>();

const loading = ref(false);
const error = ref('');
const result = ref<ExplainResponse | null>(null);
const retryAfterSec = ref<number | null>(null);

async function fetchExplanation(): Promise<void> {
  if (!props.signature) return;
  loading.value = true;
  error.value = '';
  retryAfterSec.value = null;
  result.value = null;
  try {
    const r = await api.post<ExplainResponse>(
      `/api/transfers/${encodeURIComponent(props.signature)}/explain`,
    );
    result.value = r;
  } catch (err) {
    if (err instanceof ApiHttpError) {
      if (err.status === 429) {
        const sec =
          (err.body as { retryAfterSec?: number } | null)?.retryAfterSec ?? null;
        retryAfterSec.value = sec;
        error.value = sec
          ? `Rate limit reached. Try again in ~${Math.ceil(sec / 60)} min.`
          : 'Rate limit reached. Try again later.';
      } else if (err.status === 503) {
        error.value = 'AI explanations are not configured on this server.';
      } else {
        error.value = err.message || 'Failed to generate explanation';
      }
    } else {
      error.value = 'Failed to generate explanation';
    }
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) {
      void fetchExplanation();
    } else {
      result.value = null;
      error.value = '';
      loading.value = false;
    }
  },
);

const renderedHtml = computed(() => (result.value ? renderMarkdown(result.value.content) : ''));
const ageLabel = computed(() => {
  if (!result.value) return '';
  const d = new Date(result.value.createdAt);
  return d.toLocaleString();
});

// Tiny markdown subset: paragraphs, **bold**, `code`, ordered/unordered lists.
// The narrator's system prompt restricts output to this subset (no headings,
// no code blocks, no images, no links), and the input is our own server's
// response — so we don't need a full marked+DOMPurify stack here.
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function inline(s: string): string {
  // Collapse every kind of whitespace (incl. tabs, U+00A0 non-breaking space,
  // U+2000-U+200A unicode spaces) to a single ASCII space. HTML normally
  // collapses runs of ASCII whitespace, but it leaves nbsp + unicode spaces
  // alone — the model sometimes emits those after a bold key inside a list
  // item, producing a visible 5-10char gap. Trim leading/trailing space too
  // so list-item bullets don't end up with stray padding.
  let out = escapeHtml(s.replace(/\s+/g, ' ').replace(/^ | $/g, ''));
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  return out;
}

function renderMarkdown(src: string): string {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  // Block-context the parser is currently accumulating into. Three flavours
  // mutually exclude each other; switching kind flushes the previous one.
  let block: 'ol' | 'ul' | 'bq' | null = null;
  let buf: string[] = [];   // paragraph buffer
  let bqBuf: string[] = []; // blockquote line buffer

  function flushPara(): void {
    if (buf.length > 0) {
      out.push(`<p>${buf.map(inline).join(' ')}</p>`);
      buf = [];
    }
  }
  function closeBlock(): void {
    if (block === 'ol' || block === 'ul') {
      out.push(`</${block}>`);
    } else if (block === 'bq') {
      out.push(`<blockquote>${bqBuf.map(inline).join(' ')}</blockquote>`);
      bqBuf = [];
    }
    block = null;
  }

  for (const raw of lines) {
    const line = raw.trim();
    if (line === '') {
      flushPara();
      closeBlock();
      continue;
    }
    const ol = /^(\d+)\.\s+(.*)$/.exec(line);
    const ul = /^[-*]\s+(.*)$/.exec(line);
    const bq = /^>\s*(.*)$/.exec(line);
    if (ol) {
      flushPara();
      if (block !== 'ol') {
        closeBlock();
        out.push('<ol>');
        block = 'ol';
      }
      out.push(`<li>${inline(ol[2]!)}</li>`);
    } else if (ul) {
      flushPara();
      if (block !== 'ul') {
        closeBlock();
        out.push('<ul>');
        block = 'ul';
      }
      out.push(`<li>${inline(ul[1]!)}</li>`);
    } else if (bq) {
      flushPara();
      if (block !== 'bq') {
        closeBlock();
        block = 'bq';
      }
      bqBuf.push(bq[1]!);
    } else {
      closeBlock();
      buf.push(line);
    }
  }
  flushPara();
  closeBlock();
  return out.join('\n');
}
</script>

<template>
  <div v-if="open" class="overlay" @click.self="emit('close')">
    <div class="card">
      <header>
        <div class="title-row">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M12 2a4 4 0 0 0-4 4c0 1.5.8 2.8 2 3.5V12h4V9.5c1.2-.7 2-2 2-3.5a4 4 0 0 0-4-4z" />
            <path d="M9 18h6" />
            <path d="M10 22h4" />
          </svg>
          <h2>What happened in this transaction</h2>
        </div>
        <button type="button" class="close" aria-label="Close" @click="emit('close')">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <line x1="6" y1="6" x2="18" y2="18" />
            <line x1="18" y1="6" x2="6" y2="18" />
          </svg>
        </button>
      </header>

      <div v-if="loading" class="body loading">
        <div class="spinner" aria-hidden="true"></div>
        <p>Reading the transaction…</p>
      </div>

      <div v-else-if="error" class="body error">
        <p>{{ error }}</p>
        <button
          v-if="!retryAfterSec"
          type="button"
          class="ghost"
          @click="fetchExplanation"
        >
          Retry
        </button>
      </div>

      <div v-else-if="result" class="body">
        <div class="prose" v-html="renderedHtml"></div>
        <footer>
          <span class="meta">
            <template v-if="result.cached">Cached</template>
            <template v-else>Generated just now</template>
            · {{ result.model }} · {{ ageLabel }}
          </span>
        </footer>
        <p class="disclaimer">AI-generated — verify on-chain if it matters.</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  background: rgba(31, 30, 27, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 200;
  padding: 24px;
  -webkit-backdrop-filter: blur(2px);
  backdrop-filter: blur(2px);
}
.card {
  width: 100%;
  max-width: 620px;
  min-width: 0;
  box-sizing: border-box;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  padding: 20px 22px 22px;
  box-shadow: var(--shadow-pop);
  text-align: left;
}
.card > header {
  margin-bottom: 12px;
}
header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--color-fg);
}
.title-row svg {
  color: var(--color-fg-muted);
  flex-shrink: 0;
}
h2 {
  margin: 0;
  font-size: 15.5px;
  font-weight: 500;
  letter-spacing: -0.005em;
}
.close {
  border: 0;
  background: transparent;
  color: var(--color-fg-faint);
  cursor: pointer;
  padding: 4px;
  border-radius: 5px;
  display: inline-flex;
}
.close:hover {
  color: var(--color-fg);
  background: var(--color-surface);
}

.body {
  min-width: 0;
  max-width: 100%;
  min-height: 80px;
}
.loading {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--color-fg-muted);
  font-size: 13px;
  padding: 12px 2px;
}
.spinner {
  width: 14px;
  height: 14px;
  border: 2px solid var(--color-border-strong);
  border-top-color: var(--color-fg);
  border-radius: 50%;
  animation: spin 700ms linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.error {
  color: var(--color-danger);
  font-size: 13px;
  display: grid;
  gap: 10px;
}
.error p {
  margin: 0;
}
.ghost {
  justify-self: start;
  padding: 7px 12px;
  border-radius: 6px;
  font-size: 12px;
  cursor: pointer;
  background: var(--color-bg);
  color: var(--color-fg);
  border: 1px solid var(--color-border);
}
.ghost:hover {
  border-color: var(--color-border-strong);
}

.prose {
  font-size: 12px;
  line-height: 1.55;
  color: var(--color-fg);
  min-width: 0;
  max-width: 100%;
  padding-bottom: 20px;
  /* Sledgehammer: every descendant inherits these — needed because
   * scoped :deep() rules per-element kept letting <p> blow past the
   * card on long English paragraphs. Forcing wrap rules + clamped
   * widths on the universal selector means there's no element type
   * that can escape, regardless of what the markdown emits. */
  overflow-wrap: anywhere;
  word-break: break-word;
}
.prose :deep(*) {
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  overflow-wrap: anywhere;
  word-break: break-word;
  white-space: normal;
}
.prose :deep(p) {
  margin: 0 0 9px;
}
.prose :deep(p:last-child) {
  margin-bottom: 0;
}
.prose :deep(ol),
.prose :deep(ul) {
  margin: 4px 0 9px;
  padding-left: 22px;
}
.prose :deep(li) {
  margin: 2px 0;
}
.prose :deep(strong) {
  font-weight: 600;
}
.prose :deep(code) {
  display: inline;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.9em;
  padding: 1px 5px;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: 4px;
  /* Long base58/signature strings shouldn't push the line — break
   * anywhere inside the code chunk if needed. */
  word-break: break-all;
  overflow-wrap: anywhere;
}
.prose :deep(blockquote) {
  margin: 6px 0 9px;
  padding: 6px 10px;
  border-left: 2px solid var(--color-border-strong);
  background: var(--color-surface);
  border-radius: 0 4px 4px 0;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-fg-muted);
  max-width: 100%;
  min-width: 0;
  /* Mono font is wider per character — be especially aggressive about
   * wrapping inside blockquotes so they never push past .prose. */
  word-break: break-word;
  overflow-wrap: anywhere;
  white-space: normal;
}

footer {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  align-items: center;
  padding-top: 10px;
  border-top: 1px solid var(--color-border);
  font-size: 11px;
  color: var(--color-fg-faint);
}
.disclaimer {
  margin: 10px 0 0;
  font-size: 11px;
  color: var(--color-fg-faint);
}
</style>
