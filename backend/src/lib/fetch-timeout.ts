/**
 * Wrap a fetch impl so the ENTIRE request cycle — sending the request, getting
 * headers, AND reading the body — is bounded by `timeoutMs`. Without this a hung
 * external API (Helius / DefiLlama behind Cloudflare / ATA RPC) blocks the sync
 * pipeline forever: the per-user queue slot is held by a request that never
 * completes, so the sync never reaches its final SWAP-classification pass.
 *
 * Why not just `AbortSignal.timeout` on the request: that aborts `fetch()`
 * itself, which resolves as soon as the response HEADERS arrive. The real hang
 * is in `res.json()` / `res.text()` — reading the BODY — and the native undici
 * body stream does not reliably abort on a post-resolve signal. So we both:
 *   1. pass an AbortController signal into fetch (aborts a stuck request), and
 *   2. wrap the returned Response so its body-reading methods race the same
 *      timeout and reject if the body stalls.
 * A caller-supplied signal still aborts the request too, via AbortSignal.any.
 */

class FetchTimeoutError extends Error {
  constructor(ms: number) {
    super(`fetch exceeded ${ms}ms timeout`);
    this.name = 'FetchTimeoutError';
  }
}

export function withFetchTimeout(f: typeof fetch, timeoutMs: number): typeof fetch {
  return (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const controller = new AbortController();
    const signal = init?.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;

    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      controller.abort(); // tears down the underlying socket
    }, timeoutMs);
    const clear = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    // Reject the timeout deadline as a promise so body reads can race it — the
    // native body stream may ignore the signal, so we don't rely on it alone.
    const deadline = new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(new FetchTimeoutError(timeoutMs));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    // The deadline promise is only ever awaited inside Promise.race below; add a
    // no-op catch so an unraced rejection can't surface as an unhandled rejection.
    deadline.catch(() => {});

    let res: Response;
    try {
      res = await Promise.race([f(url, { ...init, signal }), deadline]);
    } catch (err) {
      clear();
      throw err;
    }

    // Wrap the body-reading methods so a stalled body can't outlive the timeout.
    // Each read races the same deadline; the first to finish wins and clears it.
    const raceBody = <T>(p: Promise<T>): Promise<T> =>
      Promise.race([p, deadline]).finally(clear) as Promise<T>;

    return new Proxy(res, {
      get(target, prop, receiver) {
        if (prop === 'json') return () => raceBody(target.json());
        if (prop === 'text') return () => raceBody(target.text());
        if (prop === 'arrayBuffer') return () => raceBody(target.arrayBuffer());
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }) as typeof fetch;
}
