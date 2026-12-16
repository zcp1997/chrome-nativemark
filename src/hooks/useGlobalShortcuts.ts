import { useEffect, useRef } from 'react';

export interface GlobalShortcutHandlers {
  readonly onToggleSidebar: () => void;
  readonly onOpenHelp: () => void;
  readonly onOpenSearch: () => void;
  /** Escape outside dialogs (close menus / tooltip). */
  readonly onEscape: () => void;
}

function isDialogOpen(id: string): boolean {
  return (document.getElementById(id) as HTMLDialogElement | null)?.open === true;
}

/**
 * Page-level shortcuts `/` `[` `?` `Esc` (ignored while composing, inside inputs, with modifiers,
 * or while a modal dialog is open). Listener is registered once; handlers are read from a ref.
 */
export function useGlobalShortcuts(handlers: GlobalShortcutHandlers): void {
  const handlersRef = useRef(handlers);
  useEffect(() => {
    handlersRef.current = handlers;
  });

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (
        ev.defaultPrevented ||
        ev.isComposing ||
        ev.keyCode === 229 ||
        isDialogOpen('helpDlg') ||
        isDialogOpen('searchDlg')
      ) {
        return;
      }
      const h = handlersRef.current;

      if (ev.key === 'Escape') {
        h.onEscape();
        return;
      }

      const target = ev.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        ev.ctrlKey ||
        ev.metaKey ||
        ev.altKey ||
        ev.repeat ||
        target?.isContentEditable ||
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT'
      ) {
        return;
      }

      if (ev.key === '[') {
        ev.preventDefault();
        h.onToggleSidebar();
      } else if (ev.key === '?') {
        ev.preventDefault();
        h.onOpenHelp();
      } else if (ev.key === '/') {
        ev.preventDefault();
        // Opening search also starts the pinyin load in the same keydown task
        h.onOpenSearch();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);
}
