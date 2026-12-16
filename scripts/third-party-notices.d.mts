export interface NoticesFs {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf8'): string;
  readdirSync(path: string): string[];
}

export declare function normalizeModuleId(id: string): string | null;
export declare function collectPackageRoots(moduleIds: Iterable<string>, fsImpl?: NoticesFs): string[];
export declare function renderNotices(roots: readonly string[], fsImpl?: NoticesFs): string;
