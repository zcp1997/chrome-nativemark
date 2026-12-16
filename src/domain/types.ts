export type ThemePreference = 'system' | 'light' | 'dark';
export type LightBgPreset = 'paper' | 'neutral' | 'zinc' | 'slate' | 'stone';
export type ResolvedTone = 'light' | 'dark';
export type ViewMode = 'grid' | 'list';
/** Which folder a newly opened tab shows first: last visited, the bookmarks bar, or a pinned folder. */
export type HomeFolderMode = 'last' | 'bookmarks-bar' | 'fixed';

export interface UserSettings {
  readonly theme: ThemePreference;
  readonly lightBg: LightBgPreset;
  readonly viewMode: ViewMode;
  readonly sidebarCollapsed: boolean;
  readonly homeFolderMode: HomeFolderMode;
  /** Pinned home folder ID; only used when homeFolderMode === 'fixed' ('' when never set). */
  readonly homeFolderId: string;
}

export type SettingKey = keyof UserSettings;

export type BookmarkOrigin = 'managed' | 'account' | 'local' | 'unknown';

export type AllowedInternalUrl =
  | 'chrome://extensions/'
  | 'chrome://flags/'
  | 'chrome://inspect/'
  | 'chrome://inspect/#devices'
  | 'chrome://inspect/#pages'
  | 'chrome://inspect/#extensions'
  | 'chrome://inspect/#workers'
  | 'chrome://inspect/#service-workers'
  | 'chrome://inspect/#other'
  | 'chrome://inspect/#remote-debugging'
  | 'chrome://bookmarks/'
  | 'chrome://history/'
  | 'chrome://downloads/'
  | 'chrome://settings/';

export type AllowedInternalHost =
  | 'extensions'
  | 'flags'
  | 'inspect'
  | 'bookmarks'
  | 'history'
  | 'downloads'
  | 'settings';

export type UrlClassification =
  | {
      readonly tier: 'http';
      readonly canOpen: true;
      readonly canCopy: true;
      readonly safeHref: string;
      readonly hostname: string;
      readonly port: string;
      readonly hostLabel: string;
      readonly safePath: string;
      readonly reason: '';
    }
  | {
      readonly tier: 'internal-allow';
      readonly canOpen: true;
      readonly canCopy: true;
      readonly safeHref: AllowedInternalUrl;
      readonly hostname: AllowedInternalHost;
      readonly port: '';
      readonly hostLabel: string;
      readonly safePath: '';
      readonly reason: '白名单内部页';
    }
  | {
      readonly tier: 'file';
      readonly canOpen: false;
      readonly canCopy: true;
      readonly safeHref: null;
      readonly hostname: '';
      readonly port: '';
      readonly hostLabel: string;
      readonly safePath: '';
      readonly reason: '浏览器限制直开本地文件，可显式复制地址';
    }
  | {
      readonly tier: 'blocked';
      readonly canOpen: false;
      readonly canCopy: boolean;
      readonly safeHref: null;
      readonly hostname: '';
      readonly port: '';
      readonly hostLabel: string;
      readonly safePath: '';
      readonly reason: string;
    };

export interface NativeBookmarkNode {
  readonly id: string;
  readonly parentId?: string;
  readonly title: string;
  readonly url?: string;
  readonly index?: number;
  readonly folderType?: string;
  readonly syncing?: boolean;
  readonly unmodifiable?: 'managed';
  readonly children?: readonly NativeBookmarkNode[];
}

export interface FolderEntry {
  readonly kind: 'folder';
  readonly id: string;
  readonly parentId: string | null;
  readonly title: string;
  readonly displayTitle: string;
  readonly order: number;
  readonly folderType?: string;
  readonly syncing?: boolean;
  readonly unmodifiable?: 'managed';
  readonly origin: BookmarkOrigin;
  /** Short badge shown only when disambiguation is needed (e.g. '账号' / '本地' / '受管') */
  readonly originTag: string;
  /** Accessible & path label including origin disambiguation when needed */
  readonly disambiguatedLabel: string;
  readonly childIds: readonly string[];
  /** Half-open Euler tour range [linkStart, linkEnd) into BookmarkSnapshot.linkIds (O(1) memory) */
  readonly linkStart: number;
  readonly linkEnd: number;
}

export interface LinkEntry {
  readonly kind: 'link';
  readonly id: string;
  readonly parentId: string;
  readonly title: string;
  readonly displayTitle: string;
  readonly isUntitled: boolean;
  readonly rawUrl: string;
  readonly order: number;
  readonly syncing?: boolean;
  readonly unmodifiable?: 'managed';
  readonly urlInfo: UrlClassification;
}

export type BookmarkEntry = FolderEntry | LinkEntry;

export interface BookmarkSnapshot {
  readonly revision: number;
  readonly rootIds: readonly string[];
  readonly byId: ReadonlyMap<string, BookmarkEntry>;
  /** Pre-order DFS ordered link IDs; each folder's descendants form a contiguous slice [linkStart, linkEnd) */
  readonly linkIds: readonly string[];
}
