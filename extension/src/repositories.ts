// Which GitHub repositories feed the Inbox, and where each one is cloned on
// this machine (see ADR 0010).
//
// A repository comes from the Repositories setting, from a folder open in one
// of the Reviewer's windows whose remote is on GitHub, or from a folder the
// Reviewer picked or named. Folders seen in a window, and repositories picked,
// are remembered in the extension's storage, so the review window, which
// never holds the Reviewer's own folders, knows them too. The Reviewer can
// stop watching any of them, which is remembered there as well.

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { git } from "./git";
import {
  gitHubHost,
  gitHubRepository,
  isRepositoryName,
  namesRepository,
} from "./repositoryNames";
import {
  activeClone,
  emptyStore,
  isStopped,
  KnownRepository,
  knownRepositories,
  OpenFolder,
  parseStore,
  remember,
  same,
  serializeStore,
  Sightings,
  stopWatching,
  Store,
  watchAgain,
  watchedRepositories,
} from "./repositoryStore";

/** A GitHub repository and its clone on this machine. */
export interface LocalClone {
  /** owner/name */
  repository: string;
  clone: string;
}

/** The settings a workspace may not choose, read from the user's settings only. */
export interface UserSettings {
  /** The GitHub API base URL. */
  apiUrl(): string;
  /** `dearReviewer.localClones`, with `~` expanded. */
  localClones(): Record<string, string>;
}

export class Repositories {
  private readonly file: string;
  private readonly changed = new vscode.EventEmitter<void>();
  /** Fires when the repositories or clones may have changed. */
  readonly onDidChange = this.changed.event;
  private openHere: OpenFolder[] = [];
  private scanning: Promise<void> = Promise.resolve();

  constructor(
    private readonly storageDir: string,
    /** The Repositories setting; a workspace may set it. */
    private readonly listed: () => string[],
    private readonly user: UserSettings
  ) {
    this.file = path.join(storageDir, "repositories.json");
  }

  /**
   * Reads which repositories the folders open in this window are clones of,
   * and remembers them. Only a trusted window's folders count: git reads a
   * repository's own config, which can name programs to run.
   */
  scanWindow(): Promise<void> {
    const scan = this.scanning.then(async () => {
      const folders = vscode.workspace.isTrusted
        ? (vscode.workspace.workspaceFolders ?? []).filter(
            (f) => f.uri.scheme === "file" && !this.isOurs(f.uri.fsPath)
          )
        : [];
      const host = gitHubHost(this.user.apiUrl());
      const found = await Promise.all(
        folders.map((f) => openFolder(f.uri.fsPath, host))
      );
      const before = signature(this.openHere);
      this.openHere = found.filter((f): f is OpenFolder => !!f);
      const opened = signature(this.openHere) !== before;
      let store = this.read();
      let remembered = false;
      for (const folder of this.openHere) {
        const repository = folder.repository;
        if (!repository) continue;
        const known = store.remembered.find((r) =>
          same(r.repository, repository)
        );
        if (known?.clone === folder.clone) continue;
        store = remember(store, { repository, clone: folder.clone });
        remembered = true;
      }
      if (remembered) this.write(store);
      if (opened || remembered) this.changed.fire();
    });
    this.scanning = scan.catch(() => undefined);
    return this.scanning;
  }

  /** The Dashboard's repositories: the setting's, this window's folders', and the remembered ones, less the stopped. */
  async inboxRepositories(): Promise<string[]> {
    await this.scanning;
    return watchedRepositories(this.sightings(), this.read());
  }

  /** Whether the Reviewer stopped watching a repository that would otherwise feed the Dashboard. */
  async anyStopped(): Promise<boolean> {
    return (await this.known()).some((k) => k.stopped);
  }

  /** Every repository with a source, watched or stopped, with its sources and clone. */
  async known(): Promise<KnownRepository[]> {
    await this.scanning;
    return knownRepositories(this.sightings(), this.read(), fs.existsSync);
  }

  /** The clones of the Dashboard's repositories, one entry per clone. */
  async inboxClones(): Promise<LocalClone[]> {
    const found = new Map<string, LocalClone>();
    for (const repository of await this.inboxRepositories()) {
      const clone = await this.cloneOf(repository);
      if (clone && !found.has(path.resolve(clone)))
        found.set(path.resolve(clone), { repository, clone });
    }
    return [...found.values()];
  }

  /**
   * Where the repository is cloned, whether or not it is watched: the Local
   * Clones setting, else a folder open in this window, else a clone
   * remembered from another window or picked by the Reviewer.
   */
  async cloneOf(repository: string): Promise<string | undefined> {
    await this.scanning;
    const clone = activeClone(
      repository,
      this.sightings(),
      this.read(),
      fs.existsSync
    );
    if (clone && (clone.fromLocalClones || !clone.missing)) return clone.path;
  }

  /**
   * Remembers a folder the Reviewer picked as the clone of `repository`, if
   * it is the top of a git repository with a remote that names it.
   * Gives the reason when it isn't.
   */
  async rememberClone(
    repository: string,
    folder: string
  ): Promise<{ clone: string } | { problem: string }> {
    if (!isRepositoryName(repository))
      return {
        problem: `${repository} isn't a GitHub repository name, owner/name.`,
      };
    const clone = path.resolve(folder);
    if (this.isOurs(clone))
      return { problem: `${clone} is one of Dear Reviewer's own worktrees.` };
    const urls = await remoteUrls(clone);
    if (!urls)
      return { problem: `${clone} isn't the top folder of a git repository.` };
    if (!urls.some((url) => namesRepository(url, repository)))
      return { problem: `No remote of ${clone} points at ${repository}.` };
    this.update((store) => remember(store, { repository, clone }));
    return { clone };
  }

  /**
   * Watches the GitHub repository a folder the Reviewer picked is a clone
   * of, remembering the folder as its clone, and gives that repository.
   */
  async rememberFolder(
    folder: string
  ): Promise<{ repository: string } | { problem: string }> {
    const clone = path.resolve(folder);
    if (this.isOurs(clone))
      return { problem: `${clone} is one of Dear Reviewer's own worktrees.` };
    const found = await openFolder(clone, gitHubHost(this.user.apiUrl()));
    if (!found)
      return { problem: `${clone} isn't the top folder of a git repository.` };
    if (!found.repository)
      return {
        problem: `No remote of ${clone} is on ${gitHubHost(this.user.apiUrl())}.`,
      };
    const repository = found.repository;
    this.update((store) =>
      watchAgain(remember(store, { repository, clone }), repository)
    );
    return { repository };
  }

  /** Watches a repository by name, without a clone, unless one is known. */
  addByName(repository: string): void {
    this.update((store) =>
      watchAgain(remember(store, { repository }), repository)
    );
  }

  /** Leaves the repository out of the Dashboard, whatever its source, until watched again. */
  stopWatching(repository: string): void {
    this.update((store) => stopWatching(store, repository));
  }

  watchAgain(repository: string): void {
    this.update((store) => watchAgain(store, repository));
  }

  /** The remembered clones of the watched repositories, for Open Change. */
  rememberedClones(): LocalClone[] {
    const store = this.read();
    return store.remembered.flatMap(({ repository, clone }) =>
      clone && !isStopped(store, repository) ? [{ repository, clone }] : []
    );
  }

  private sightings(): Sightings {
    return {
      listed: this.listed(),
      open: this.openHere,
      localClones: this.user.localClones(),
    };
  }

  /** Folders in the extension's storage: Change worktrees and the review window's home. */
  private isOurs(folder: string): boolean {
    const storage = realpath(this.storageDir);
    const real = realpath(folder);
    return real === storage || real.startsWith(storage + path.sep);
  }

  private read(): Store {
    try {
      return parseStore(fs.readFileSync(this.file, "utf8"));
    } catch {
      return emptyStore;
    }
  }

  private update(change: (store: Store) => Store): void {
    this.write(change(this.read()));
    this.changed.fire();
  }

  private write(store: Store): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}`;
    fs.writeFileSync(temp, serializeStore(store));
    fs.renameSync(temp, this.file);
  }
}

/**
 * The folder, if it is the top of a git repository, with the repository it
 * adds to the Inbox: its `upstream` remote's on GitHub, else its `origin`'s,
 * else the first remote's that is on GitHub.
 */
async function openFolder(
  folder: string,
  host: string
): Promise<OpenFolder | undefined> {
  const remotes = await remotesOf(folder);
  if (!remotes) return;
  const onGitHub = remotes.flatMap(({ name, url }) => {
    const repository = gitHubRepository(url, host);
    return repository ? [{ name, repository }] : [];
  });
  const chosen =
    onGitHub.find((r) => r.name === "upstream") ??
    onGitHub.find((r) => r.name === "origin") ??
    onGitHub[0];
  return {
    clone: folder,
    repository: chosen?.repository,
    named: onGitHub.map((r) => r.repository),
  };
}

async function remoteUrls(folder: string): Promise<string[] | undefined> {
  return (await remotesOf(folder))?.map((r) => r.url);
}

/**
 * The remotes of the git repository whose top folder this is, with their URLs
 * as configured (before any `insteadOf` rewriting). Undefined if the folder
 * isn't the top of a git repository: a folder inside a repository doesn't
 * count, so opening some folder under a clone doesn't make it the clone.
 */
async function remotesOf(
  folder: string
): Promise<{ name: string; url: string }[] | undefined> {
  if (!fs.existsSync(path.join(folder, ".git"))) return;
  try {
    const top = await git(folder, "rev-parse", "--show-toplevel");
    if (realpath(top) !== realpath(folder)) return;
  } catch {
    return;
  }
  const config = await git(
    folder,
    "config",
    "--get-regexp",
    "^remote\\..*\\.url$"
  ).catch(() => "");
  const remotes: { name: string; url: string }[] = [];
  for (const line of config.split("\n")) {
    const match = /^remote\.(.+)\.url (.+)$/.exec(line);
    if (match) remotes.push({ name: match[1], url: match[2] });
  }
  return remotes;
}

function signature(folders: OpenFolder[]): string {
  return JSON.stringify(folders.map((f) => [f.clone, f.repository, f.named]));
}

function realpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}
