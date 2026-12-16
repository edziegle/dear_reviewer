// What Dear Reviewer keeps in repositories.json, and how each repository it
// knows of feeds the Dashboard: where it comes from, where it is cloned, and
// whether the Reviewer stopped watching it (see ADR 0010). Plain Node, so unit
// tests load it.

import * as path from "path";
import { isRepositoryName } from "./repositoryNames";

/** A repository remembered from a window or added by the Reviewer, with its clone if one is known. */
export interface Remembered {
  /** owner/name */
  repository: string;
  clone?: string;
}

/** The contents of repositories.json. */
export interface Store {
  remembered: Remembered[];
  /** The repositories the Reviewer stopped watching, whatever their source. */
  stopped: string[];
}

/** Where a repository the Dashboard lists comes from. */
export type Source = "Open folder" | "Repositories setting" | "Remembered";

/** A folder open in this window: its clone, and the GitHub repositories its remotes name. */
export interface OpenFolder {
  clone: string;
  /** The repository the folder adds to the Dashboard. */
  repository?: string;
  /** Every repository its remotes name, for finding a pull request's clone. */
  named: string[];
}

/** Everything that names a repository, apart from repositories.json. */
export interface Sightings {
  /** The Repositories setting. */
  listed: string[];
  open: OpenFolder[];
  /** The Local Clones setting. */
  localClones: Record<string, string>;
}

/** The clone the Dashboard uses for a repository. */
export interface ActiveClone {
  path: string;
  /** Set in the Local Clones setting, which wins over every other clone. */
  fromLocalClones: boolean;
  /** Configured or remembered, but no longer on disk. */
  missing: boolean;
}

/** A repository with a source, as Manage Repositories lists it. */
export interface KnownRepository {
  repository: string;
  sources: Source[];
  clone?: ActiveClone;
  stopped: boolean;
}

export const emptyStore: Store = { remembered: [], stopped: [] };

/**
 * Reads repositories.json: an object with `remembered` and `stopped`, or the
 * earlier array of `{ repository, clone }`. Leaves out what isn't valid.
 */
export function parseStore(text: string | undefined): Store {
  let data: unknown;
  try {
    data = JSON.parse(text ?? "");
  } catch {
    return emptyStore;
  }
  if (Array.isArray(data))
    return {
      remembered: data.filter(
        (e): e is Remembered => validEntry(e) && e.clone !== undefined
      ),
      stopped: [],
    };
  if (typeof data !== "object" || data === null) return emptyStore;
  const { remembered, stopped } = data as Record<string, unknown>;
  return {
    remembered: Array.isArray(remembered)
      ? remembered
          .filter(validEntry)
          .map(({ repository, clone }) =>
            clone === undefined ? { repository } : { repository, clone }
          )
      : [],
    stopped: Array.isArray(stopped)
      ? unique(
          stopped.filter(
            (s): s is string => typeof s === "string" && isRepositoryName(s)
          )
        )
      : [],
  };
}

export function serializeStore(store: Store): string {
  return JSON.stringify(store, null, 2);
}

/**
 * Remembers the repository, with its clone, or with the clone already
 * remembered when none is given. Leaves whether it is stopped alone.
 */
export function remember(store: Store, entry: Remembered): Store {
  const known = store.remembered.find((r) =>
    same(r.repository, entry.repository)
  );
  const clone = entry.clone ?? known?.clone;
  return {
    ...store,
    remembered: [
      ...store.remembered.filter((r) => !same(r.repository, entry.repository)),
      clone === undefined
        ? { repository: entry.repository }
        : { repository: entry.repository, clone },
    ],
  };
}

export function stopWatching(store: Store, repository: string): Store {
  if (isStopped(store, repository)) return store;
  return { ...store, stopped: [...store.stopped, repository] };
}

export function watchAgain(store: Store, repository: string): Store {
  return {
    ...store,
    stopped: store.stopped.filter((s) => !same(s, repository)),
  };
}

export function isStopped(store: Store, repository: string): boolean {
  return store.stopped.some((s) => same(s, repository));
}

/**
 * The repositories the Dashboard lists, in the order their sources come:
 * the setting's, this window's folders', then the remembered ones, without
 * the stopped ones.
 */
export function watchedRepositories(
  sightings: Sightings,
  store: Store
): string[] {
  return namesOf(sightings, store).filter((name) => !isStopped(store, name));
}

/** Every repository with a source, watched or stopped, sorted by name. */
export function knownRepositories(
  sightings: Sightings,
  store: Store,
  exists: (folder: string) => boolean
): KnownRepository[] {
  return namesOf(sightings, store)
    .map((repository) => {
      const clone = activeClone(repository, sightings, store, exists);
      return {
        repository,
        sources: sourcesOf(repository, sightings, store),
        ...(clone && { clone }),
        stopped: isStopped(store, repository),
      };
    })
    .sort((a, b) =>
      a.repository.toLowerCase().localeCompare(b.repository.toLowerCase())
    );
}

/**
 * The clone of the repository: the Local Clones setting's, even when that
 * folder is gone, else a folder open in this window whose remotes name it,
 * else the remembered one.
 */
export function activeClone(
  repository: string,
  sightings: Sightings,
  store: Store,
  exists: (folder: string) => boolean
): ActiveClone | undefined {
  for (const [name, clone] of Object.entries(sightings.localClones)) {
    if (same(name, repository) && clone)
      return { path: clone, fromLocalClones: true, missing: !exists(clone) };
  }
  const open = sightings.open.find((f) =>
    f.named.some((n) => same(n, repository))
  );
  if (open) return { path: open.clone, fromLocalClones: false, missing: false };
  const known = store.remembered.find((r) => same(r.repository, repository));
  if (known?.clone)
    return {
      path: known.clone,
      fromLocalClones: false,
      missing: !exists(known.clone),
    };
}

/** How Manage Repositories shows a repository: its sources, then its clone. */
export function describeRow(known: KnownRepository): {
  description: string;
  detail: string;
} {
  const { clone } = known;
  const setting = clone?.fromLocalClones ? " (Local Clones setting)" : "";
  return {
    description: known.sources.join(" · "),
    detail: !clone
      ? "$(warning) No clone"
      : clone.missing
        ? `$(warning) Clone missing: ${clone.path}${setting}`
        : `${clone.path}${setting}`,
  };
}

/**
 * The repository Manage Repositories offers to add straight from what the
 * Reviewer typed: an owner/name it doesn't list yet.
 */
export function typedRepository(
  typed: string,
  known: KnownRepository[]
): string | undefined {
  const name = typed.trim();
  if (!isRepositoryName(name)) return;
  if (known.some((k) => same(k.repository, name))) return;
  return name;
}

/** What is wrong with a repository name typed to add, if anything. */
export function problemAdding(
  typed: string,
  known: KnownRepository[]
): string | undefined {
  const name = typed.trim();
  if (!name) return;
  if (!isRepositoryName(name))
    return "Type the GitHub repository as owner/name, such as acme/api.";
  const listed = known.find((k) => same(k.repository, name));
  if (listed && !listed.stopped)
    return `${listed.repository} is already on the Dashboard.`;
}

function namesOf(sightings: Sightings, store: Store): string[] {
  return unique(
    [
      ...sightings.listed,
      ...sightings.open.flatMap((f) => (f.repository ? [f.repository] : [])),
      ...store.remembered.map((r) => r.repository),
    ].filter(isRepositoryName)
  );
}

function sourcesOf(
  repository: string,
  sightings: Sightings,
  store: Store
): Source[] {
  const sources: Source[] = [];
  if (
    sightings.open.some((f) => f.repository && same(f.repository, repository))
  )
    sources.push("Open folder");
  if (sightings.listed.some((name) => same(name, repository)))
    sources.push("Repositories setting");
  if (store.remembered.some((r) => same(r.repository, repository)))
    sources.push("Remembered");
  return sources;
}

function validEntry(e: unknown): e is Remembered {
  const entry = e as Partial<Remembered> | null;
  return (
    typeof entry?.repository === "string" &&
    isRepositoryName(entry.repository) &&
    (entry.clone === undefined ||
      (typeof entry.clone === "string" && path.isAbsolute(entry.clone)))
  );
}

function unique(names: string[]): string[] {
  const result: string[] = [];
  for (const name of names)
    if (!result.some((r) => same(r, name))) result.push(name);
  return result;
}

/** GitHub matches owner/name without regard to case. */
export function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
