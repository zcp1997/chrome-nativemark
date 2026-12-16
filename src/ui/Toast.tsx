import { useEffect, useSyncExternalStore } from 'react';

interface ToastState {
  readonly msg: string;
  readonly visible: boolean;
}

const TOAST_DURATION_MS = 2200;

/**
 * Page-level toast held outside React state so `showToast` is a stable module function and showing a
 * toast never re-renders the App tree (only <ToastLayer/> subscribes).
 */
function createToastStore() {
  let state: ToastState = { msg: '', visible: false };
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const l of listeners) l();
  };

  return {
    show(msg: string) {
      state = { msg, visible: true };
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        state = { msg: state.msg, visible: false };
        emit();
      }, TOAST_DURATION_MS);
      emit();
    },
    reset() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => state,
  };
}

const toastStore = createToastStore();

export const showToast = (msg: string): void => toastStore.show(msg);

export function ToastLayer() {
  const { msg, visible } = useSyncExternalStore(toastStore.subscribe, toastStore.getSnapshot);
  useEffect(() => () => toastStore.reset(), []);
  return (
    <div id="toast" className={`toast${visible ? ' show' : ''}`} role="status" aria-live="polite">
      {msg}
    </div>
  );
}
