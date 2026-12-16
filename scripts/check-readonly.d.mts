export declare function scanSourceForBookmarkViolations(
  relPath: string,
  sourceText: string,
): string[];

export declare function scanBuiltOutputForBookmarkWrites(outDir: string): string[];

export declare function runReadOnlyCheck(rootDir?: string): {
  scannedCount: number;
  violations: string[];
};
