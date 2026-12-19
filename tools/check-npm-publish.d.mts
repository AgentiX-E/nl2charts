/**
 * The surface `tools/check-npm-publish.mjs` exposes, declared for the tests that hold the publish
 * path to its rules. The tool stays plain JavaScript for the same reason the other gates do: it
 * runs before anything is built and reads manifests, workflows and the tree as text.
 */

/** One publishable package: its directory name, manifest path and parsed manifest. */
export interface PackageEntry {
  readonly dir: string;
  readonly path: string;
  readonly json: {
    readonly name?: string;
    readonly version?: string;
    readonly license?: string;
    readonly private?: boolean;
    readonly main?: string;
    readonly module?: string;
    readonly types?: string;
    readonly exports?: unknown;
    readonly publishConfig?: { readonly access?: string };
    readonly repository?: { readonly type?: string; readonly url?: string; readonly directory?: string };
    readonly dependencies?: Readonly<Record<string, string>>;
    readonly [key: string]: unknown;
  };
}

export function loadPackages(root?: string): PackageEntry[];

export function declaredTargets(json: PackageEntry['json']): string[];

export function workspaceDeps(json: PackageEntry['json']): { section: string; name: string; range: string }[];

export function check(
  root: string,
  exists: (path: string) => boolean,
  packages?: readonly PackageEntry[],
): string[];

export function checkRelease(workflow: string, packages?: readonly PackageEntry[]): string[];
