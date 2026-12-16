import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement>;

function BaseIcon({ children, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export function BrandBookmarkIcon(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" {...props}>
      <path
        fill="currentColor"
        d="M5 3.2A1.2 1.2 0 0 1 6.2 2h11.6A1.2 1.2 0 0 1 19 3.2V21l-7-4.3L5 21V3.2Z"
      />
    </svg>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="10.5" cy="10.5" r="6.8" />
      <path d="m15.8 15.8 4.7 4.7" />
    </BaseIcon>
  );
}

export function SidebarIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2.5" y="4" width="19" height="16" rx="2.4" />
      <path d="M9 4v16" />
    </BaseIcon>
  );
}

export function GridIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="3" y="3" width="7.2" height="7.2" rx="1.4" />
      <rect x="13.8" y="3" width="7.2" height="7.2" rx="1.4" />
      <rect x="3" y="13.8" width="7.2" height="7.2" rx="1.4" />
      <rect x="13.8" y="13.8" width="7.2" height="7.2" rx="1.4" />
    </BaseIcon>
  );
}

export function ListIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M8 6h13M8 12h13M8 18h13M3.2 6h.6M3.2 12h.6M3.2 18h.6" />
    </BaseIcon>
  );
}

export function SunIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" />
    </BaseIcon>
  );
}

export function MoonIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M20.2 14.2A8.5 8.5 0 0 1 9.8 3.8a8.8 8.8 0 1 0 10.4 10.4Z" />
    </BaseIcon>
  );
}

export function SystemIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2.5" y="3.5" width="19" height="13.5" rx="2" />
      <path d="M12 17v3.5M8.5 20.5h7" />
    </BaseIcon>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="m4.5 12.2 5 4.8L19.5 6.8" />
    </BaseIcon>
  );
}

export function BookmarkBarIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M3 9.5h18" />
      <path d="M7 6.8h2.5M12 6.8h2.5" />
    </BaseIcon>
  );
}

export function OtherBookmarksIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="3.5" y="3.5" width="17" height="17" rx="2.5" />
      <path d="M8.5 4v9.5l3.5-2.1 3.5 2.1V4" />
    </BaseIcon>
  );
}

export function MobileBookmarksIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="6.5" y="2.8" width="11" height="18.4" rx="2.2" />
      <path d="M10.5 17.6h3" />
    </BaseIcon>
  );
}

export function FolderIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M3 8V6a2 2 0 0 1 2-2h4.6l2.2 2.6H19a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
      <path d="M3 9.2h18" />
    </BaseIcon>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="m9 6 6 6-6 6" />
    </BaseIcon>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5" />
    </BaseIcon>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="m6 6 12 12M6 18 18 6" />
    </BaseIcon>
  );
}

export function KeyboardIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2" y="5.5" width="20" height="13" rx="2" />
      <path d="M6 9.5h.3M9.5 9.5h.3M13 9.5h.3M16.5 9.5h.3M6 13h.3M9.5 13h.3M13 13h.3M16.5 13h.3M8.5 16h7" />
    </BaseIcon>
  );
}

export function FolderTypeIcon({
  folderType,
  className,
}: {
  readonly folderType?: string;
  readonly className?: string;
}) {
  if (folderType === 'bookmarks-bar') return <BookmarkBarIcon className={className} />;
  if (folderType === 'other') return <OtherBookmarksIcon className={className} />;
  if (folderType === 'mobile') return <MobileBookmarksIcon className={className} />;
  return <FolderIcon className={className} />;
}

export function HomeIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M3.5 10.6 12 3.8l8.5 6.8" />
      <path d="M5.8 9v10.2a.8.8 0 0 0 .8.8h3.9v-5.6h3v5.6h3.9a.8.8 0 0 0 .8-.8V9" />
    </BaseIcon>
  );
}

export function OpenExternalIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M13.5 4.5h6v6" />
      <path d="m19.5 4.5-8.2 8.2" />
      <path d="M17.5 13.8v4.4a1.8 1.8 0 0 1-1.8 1.8H5.8A1.8 1.8 0 0 1 4 18.2V8.3a1.8 1.8 0 0 1 1.8-1.8h4.4" />
    </BaseIcon>
  );
}
