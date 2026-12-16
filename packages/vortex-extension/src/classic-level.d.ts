// Minimal local typings for the optional `classic-level` native dependency.
// offlineState.ts dynamically imports it only when an offline tool runs, and
// immediately widens the result to its own structural ClassicLevelLike, so
// this declaration only needs to satisfy the import site when the package
// is absent from node_modules (the normal Vortex-plugin install layout).
declare module "classic-level" {
  export class ClassicLevel {
    constructor(location: string, options?: { keyEncoding?: string; valueEncoding?: string });
    open(): Promise<void>;
    close(): Promise<void>;
    put(key: string, value: string): Promise<void>;
    get(key: string): Promise<string | undefined>;
    iterator(options?: { gte?: string; lt?: string }): AsyncIterable<[string, string]>;
  }
}
