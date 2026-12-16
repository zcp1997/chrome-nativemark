import { useEffect, useRef } from 'react';
import { CloseIcon } from './icons';

export interface HelpDialogProps {
  readonly open: boolean;
  readonly isMac: boolean;
  readonly onClose: () => void;
}

export function HelpDialog({ open, isMac, onClose }: HelpDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const modKey = isMac ? '⌘' : 'Ctrl';

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;

    if (open && !dlg.open) {
      returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (typeof dlg.showModal === 'function') {
        dlg.showModal();
      } else {
        dlg.setAttribute('open', '');
      }
    } else if (!open && dlg.open) {
      if (typeof dlg.close === 'function') {
        dlg.close();
      } else {
        dlg.removeAttribute('open');
      }
    }
  }, [open]);

  const handleClose = () => {
    onClose();
    const target = returnFocusRef.current;
    if (target && target !== document.body && target.isConnected) {
      target.focus({ preventScroll: true });
    }
  };

  return (
    <dialog
      ref={dialogRef}
      id="helpDlg"
      className="help-dialog"
      aria-labelledby="helpTitle"
      onClose={handleClose}
      onClick={(ev) => {
        const dlg = dialogRef.current;
        if (!dlg || ev.target !== dlg) return;
        const rect = dlg.getBoundingClientRect();
        if (
          ev.clientX < rect.left ||
          ev.clientX > rect.right ||
          ev.clientY < rect.top ||
          ev.clientY > rect.bottom
        ) {
          dlg.close();
        }
      }}
    >
      <div className="help-head">
        <h2 id="helpTitle">键盘快捷键与规则</h2>
        <button
          type="button"
          className="icon-btn"
          aria-label="关闭说明"
          onClick={() => dialogRef.current?.close()}
        >
          <CloseIcon />
        </button>
      </div>

      <div className="key-row">
        <span>打开本地智能搜索</span>
        <kbd>/</kbd>
      </div>
      <div className="key-row">
        <span>选择搜索结果</span>
        <span>
          <kbd>↑</kbd> <kbd>↓</kbd>
        </span>
      </div>
      <div className="key-row">
        <span>搜索回车 / 左键点击书签</span>
        <kbd>新标签页弹出</kbd>
      </div>
      <div className="key-row">
        <span>搜索结果中的目录（回车进入）</span>
        <kbd>切换到该目录</kbd>
      </div>
      <div className="key-row">
        <span>后台打开（搜索面板保持打开）</span>
        <span>
          <kbd>{modKey}</kbd> + <kbd>Enter</kbd> / 中键
        </span>
      </div>
      <div className="key-row">
        <span>一次折叠 / 展开当前目录的全部分组</span>
        <span>
          <kbd>{isMac ? '⌥' : 'Alt'}</kbd> + 点击分组折叠按钮
        </span>
      </div>
      <div className="key-row">
        <span>收起 / 展开侧栏</span>
        <kbd>[</kbd>
      </div>
      <div className="key-row">
        <span>关闭弹窗或菜单</span>
        <kbd>Esc</kbd>
      </div>
      <div className="key-row">
        <span>查看快捷键与说明</span>
        <kbd>?</kbd>
      </div>

      <p className="help-note">
        新标签页打开时地址栏保持原生焦点，不抢占输入。本扩展严格只读 Chrome 原生书签，零主动外部网络请求；仅放行
        HTTP/HTTPS 与精确白名单内部页（chrome://extensions/、flags/、inspect/、bookmarks/、history/、downloads/、settings/ 七类页面的根地址，以及
        chrome://inspect/ 的少量指定片段）。
      </p>
    </dialog>
  );
}
