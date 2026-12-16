export declare const DEFAULT_FCP_GZIP_LIMIT: number;
export declare const FCP_GZIP_WARN: number;
export declare const DEFAULT_TOTAL_GZIP_LIMIT: number;

export declare function verifyBundleOutput(
  outDir: string,
  limits?: { fcpGzipLimit: number; totalGzipLimit: number },
): {
  errors: string[];
  assets: Array<{ relPath: string; isFcp: boolean; raw: number; gzip: number }>;
  fcpRaw: number;
  fcpGzip: number;
  totalRaw: number;
  totalGzip: number;
};
