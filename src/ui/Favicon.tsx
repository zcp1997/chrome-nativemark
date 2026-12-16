import { useMemo, useState } from 'react';
import { getMonogram } from '../domain/monogram';
import type { UrlClassification } from '../domain/types';
import { getNativeFaviconUrl } from '../platform/chrome/favicon';

export interface FaviconProps {
  readonly title: string;
  readonly urlInfo: UrlClassification;
  readonly eager?: boolean;
}

/**
 * Renders Chrome native /_favicon/ directly at 24px with NO outer frame for maximum visual clarity.
 * Only when the favicon URL is unavailable or genuinely fails to load/decode does it fall back
 * cleanly (single-shot state, zero onError recursion) to a soft neutral grapheme monogram well.
 */
export function Favicon({ title, urlInfo, eager = false }: FaviconProps) {
  const faviconUrl = useMemo(() => getNativeFaviconUrl(urlInfo), [urlInfo]);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const showImage = Boolean(faviconUrl) && failedUrl !== faviconUrl;

  if (!showImage) {
    return (
      <span className="fav is-monogram" aria-hidden="true">
        {getMonogram(title, urlInfo.hostLabel)}
      </span>
    );
  }

  return (
    <span className="fav" aria-hidden="true">
      <img
        src={faviconUrl!}
        alt=""
        width={24}
        height={24}
        loading={eager ? 'eager' : 'lazy'}
        decoding="async"
        draggable={false}
        onError={() => setFailedUrl(faviconUrl)}
        onLoad={(ev) => {
          if (ev.currentTarget.naturalWidth === 0) {
            setFailedUrl(faviconUrl);
          }
        }}
      />
    </span>
  );
}
