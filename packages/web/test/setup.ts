/**
 * The jsdom polyfills Bits UI and sonner need (spec FR14), for the two behaviour escalations the app
 * vendored — the `ui/dialog` tree and the `ui/sonner` toaster — whose primitives focus, trap, lock
 * scroll, and measure.
 *
 * It is guarded by `typeof window !== "undefined"`, so the Node-environment files (the pure
 * projections, the guards, the API/SSE clients) import it and do nothing. `environment: "node"`
 * stays the default and every component test keeps its own `// @vitest-environment jsdom` docblock,
 * so only a test that already opted into a DOM pays for these shims.
 *
 * Every shim is installed **only when jsdom lacks it**: a future jsdom that ships one keeps its own.
 * jsdom 31 already has `getComputedStyle` and `CSS.supports`, so neither is shimmed here.
 */

/** Install a value over a read-only/absent global without fighting the DOM lib's types. */
function defineValue(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
}

/**
 * A `MediaQueryList` that never matches; the primitives only ask whether a query exists and
 * subscribe to it (reduced motion, pointer type), never what it evaluates to.
 */
function mediaQueryList(query: string): MediaQueryList {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const list = {
    matches: false,
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void): void => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void): void => {
      listeners.delete(listener);
    },
    addListener: (listener: (event: MediaQueryListEvent) => void): void => {
      listeners.add(listener);
    },
    removeListener: (listener: (event: MediaQueryListEvent) => void): void => {
      listeners.delete(listener);
    },
    dispatchEvent: (): boolean => true,
  };
  return list as unknown as MediaQueryList;
}

/** `ResizeObserver`: the floating/measurement helpers register callbacks and never need a reading. */
class ObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): [] {
    return [];
  }
}

if (typeof window !== "undefined") {
  if (typeof window.matchMedia !== "function") {
    defineValue(window, "matchMedia", (query: string): MediaQueryList => mediaQueryList(query));
  }

  if (typeof globalThis.ResizeObserver !== "function") {
    defineValue(globalThis, "ResizeObserver", ObserverStub);
  }
}
