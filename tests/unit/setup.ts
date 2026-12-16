import { beforeEach } from 'vitest';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

// Always use a plain in-memory Storage so every Node version runs the same environment:
// - Node 26 exposes an experimental global localStorage getter returning undefined without --localstorage-file,
//   which can shadow jsdom's Storage;
// - jsdom's Storage treats own-property writes as storage items, so `vi.spyOn(localStorage, 'setItem')` does not
//   intercept calls there (Node 22/24).
const mem = createMemoryStorage();
Object.defineProperty(globalThis, 'localStorage', {
  value: mem,
  configurable: true,
  writable: true,
});
Object.defineProperty(window, 'localStorage', {
  value: mem,
  configurable: true,
  writable: true,
});

beforeEach(() => {
  globalThis.localStorage.clear();
});
