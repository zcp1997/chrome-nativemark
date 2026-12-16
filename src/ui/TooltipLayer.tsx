import { useEffect, useSyncExternalStore, type FocusEvent, type MouseEvent } from 'react';

interface TooltipState {
  readonly text: string;
  readonly left: number;
  readonly top: number;
}

const TOOLTIP_DELAY_MS = 320;

/**
 * Delegated card tooltip: shown after 320 ms only for truncated titles / meta lines or disabled cards.
 * State lives outside React so hovering cards never re-renders the folder view.
 */
function isTruncated(node: HTMLElement | null): boolean {
  return Boolean(node && node.scrollWidth > node.clientWidth + 1);
}

function createTooltipStore() {
  let state: TooltipState | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();
  const set = (next: TooltipState | null) => {
    if (state === next) return;
    state = next;
    for (const l of listeners) l();
  };

  const hide = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    set(null);
  };

  const schedule = (targetEl: EventTarget | null, relatedEl: EventTarget | null) => {
    const tile = targetEl instanceof Element ? targetEl.closest<HTMLElement>('.tile') : null;
    if (!tile || (relatedEl instanceof Node && tile.contains(relatedEl))) return;
    hide();

    const baseText = tile.dataset.tip;
    if (!baseText) return;
    const titleTruncated = isTruncated(tile.querySelector<HTMLElement>('.card-title'));
    // The secondary line only ever holds text the card already displays (host:port / safe path), never rawUrl
    const metaText = tile.dataset.tipMeta ?? '';
    const metaTruncated = metaText !== '' && isTruncated(tile.querySelector<HTMLElement>('.card-meta'));
    if (!titleTruncated && !metaTruncated && !tile.classList.contains('is-disabled')) return;
    const tipText = metaTruncated ? `${baseText}\n${metaText}` : baseText;

    timer = setTimeout(() => {
      timer = null;
      if (!tile.isConnected) return;
      const rect = tile.getBoundingClientRect();
      const estimatedWidth = Math.min(400, Math.max(180, tipText.length * 10));
      const left = Math.max(10, Math.min(rect.left, window.innerWidth - estimatedWidth - 12));
      const top = rect.bottom + 48 > window.innerHeight ? Math.max(10, rect.top - 40) : rect.bottom + 6;
      set({ text: tipText, left, top });
    }, TOOLTIP_DELAY_MS);
  };

  return {
    hide,
    schedule,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => state,
  };
}

const tooltipStore = createTooltipStore();

export const hideTooltip = (): void => tooltipStore.hide();

/** Stable delegated handlers for the <main> element. */
export const tooltipHandlers = {
  onMouseOver: (ev: MouseEvent<HTMLElement>) => tooltipStore.schedule(ev.target, ev.relatedTarget),
  onFocus: (ev: FocusEvent<HTMLElement>) => tooltipStore.schedule(ev.target, ev.relatedTarget),
  onMouseOut: (ev: MouseEvent<HTMLElement>) => leave(ev.target, ev.relatedTarget),
  onBlur: (ev: FocusEvent<HTMLElement>) => leave(ev.target, ev.relatedTarget),
} as const;

function leave(target: EventTarget | null, related: EventTarget | null) {
  const tile = target instanceof Element ? target.closest<HTMLElement>('.tile') : null;
  if (tile && !(related instanceof Node && tile.contains(related))) {
    tooltipStore.hide();
  }
}

export function TooltipLayer() {
  const tooltip = useSyncExternalStore(tooltipStore.subscribe, tooltipStore.getSnapshot);

  useEffect(() => {
    window.addEventListener('resize', hideTooltip);
    return () => {
      window.removeEventListener('resize', hideTooltip);
      hideTooltip();
    };
  }, []);

  if (!tooltip) return null;
  return (
    <div
      id="tip"
      className="tooltip"
      role="tooltip"
      style={{ left: `${tooltip.left}px`, top: `${tooltip.top}px` }}
    >
      {tooltip.text}
    </div>
  );
}
