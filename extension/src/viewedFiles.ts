// Which of a Change's files the Reviewer has marked viewed.

import * as fs from "fs";
import * as path from "path";
import type { GitHubClient } from "./github/client";
import type { Change, PullRequestRef } from "./openChanges";

/**
 * Viewed state for a Change's files, by path relative to the repository root.
 * Local Changes keep it in the extension's storage; pull requests keep it on
 * GitHub.
 */
export interface ViewedFiles {
  viewed(change: Change): Promise<ReadonlySet<string>>;
  setViewed(change: Change, paths: string[], viewed: boolean): Promise<void>;
  /** Lets go of what's kept for a Change that stopped; what outlives it stays. */
  forget(change: Change): Promise<void>;
}

/**
 * Keeps viewed files in a file in the extension's storage, so they survive
 * reloads and every window sees the same state. They are kept by the
 * Change's conversation, its branch or commit range, rather than by its id,
 * so they outlive the Change's stopping (ADR 0040); `forgetConversation`
 * drops them once the branch is over.
 */
export class LocalViewedFiles implements ViewedFiles {
  private readonly file: string;

  constructor(storageDir: string) {
    this.file = path.join(storageDir, "viewed-files.json");
  }

  async viewed(change: Change): Promise<ReadonlySet<string>> {
    return new Set(this.read()[change.conversation] ?? []);
  }

  async setViewed(
    change: Change,
    paths: string[],
    viewed: boolean
  ): Promise<void> {
    const all = this.read();
    const files = new Set(all[change.conversation] ?? []);
    for (const p of paths) {
      if (viewed) files.add(p);
      else files.delete(p);
    }
    all[change.conversation] = [...files].sort();
    if (files.size === 0) delete all[change.conversation];
    this.write(all);
  }

  /** Stopping a Change keeps its viewed files, for when it is opened again. */
  async forget(): Promise<void> {}

  /** Drops the viewed files of a branch or pull request that is over. */
  forgetConversation(conversation: string): void {
    const all = this.read();
    if (!(conversation in all)) return;
    delete all[conversation];
    this.write(all);
  }

  private read(): Record<string, string[]> {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8")) as Record<
        string,
        string[]
      >;
    } catch {
      return {};
    }
  }

  private write(all: Record<string, string[]>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(all, null, 2));
  }
}

/** How long after GitHub takes a mark its answer may leave the mark out. */
const MARK_SHOWN_WITHIN_MS = 60_000;

/** A mark the Reviewer made, laid over GitHub's answer until it shows it. */
interface Mark {
  viewed: boolean;
  /** When GitHub took the mark; unset while the mark is on its way. */
  takenAt?: number;
}

/**
 * GitHub's own viewed-file state for a pull request, so it matches github.com
 * and follows the Reviewer to other machines.
 *
 * GitHub can be slow to take a mark and slower to show it, so the Reviewer's
 * own marks count from the moment they're made, until GitHub's answer shows
 * them or a minute after GitHub took them, whichever comes first. After that
 * GitHub's answer wins, so a change made elsewhere isn't hidden for long.
 */
export class GitHubViewedFiles implements ViewedFiles {
  /** The Reviewer's marks, by pull request and then by path. */
  private readonly marks = new Map<string, Map<string, Mark>>();

  constructor(
    private readonly github: Pick<
      GitHubClient,
      "pullRequestFiles" | "setFilesViewed"
    >,
    private readonly now: () => number = Date.now
  ) {}

  async viewed(change: Change): Promise<ReadonlySet<string>> {
    const { files } = await this.files(change);
    const viewed = new Set(files.filter((f) => f.viewed).map((f) => f.path));
    const marks = this.marks.get(this.key(change));
    if (!marks) return viewed;
    for (const [path, mark] of marks) {
      if (this.settled(mark, viewed.has(path))) marks.delete(path);
      else if (mark.viewed) viewed.add(path);
      else viewed.delete(path);
    }
    if (marks.size === 0) this.marks.delete(this.key(change));
    return viewed;
  }

  async setViewed(
    change: Change,
    paths: string[],
    viewed: boolean
  ): Promise<void> {
    const key = this.key(change);
    const marks = this.marks.get(key) ?? new Map<string, Mark>();
    this.marks.set(key, marks);
    const made = paths.map((path) => {
      const mark: Mark = { viewed };
      marks.set(path, mark);
      return [path, mark] as const;
    });
    // Only marks no later mark of the same file has replaced.
    const ours = () => made.filter(([path, mark]) => marks.get(path) === mark);
    try {
      const { id } = await this.files(change);
      await this.github.setFilesViewed(id, paths, viewed);
    } catch (error) {
      for (const [path] of ours()) marks.delete(path);
      throw error;
    }
    const takenAt = this.now();
    for (const [, mark] of ours()) mark.takenAt = takenAt;
  }

  /** Viewed state stays on GitHub, where it outlives the Change. */
  async forget(): Promise<void> {}

  /** Whether GitHub's answer should win over a mark again. */
  private settled(mark: Mark, shownViewed: boolean): boolean {
    if (mark.takenAt === undefined) return false;
    return (
      shownViewed === mark.viewed ||
      this.now() - mark.takenAt >= MARK_SHOWN_WITHIN_MS
    );
  }

  private key(change: Change): string {
    const { repository, number } = this.pullRequest(change);
    return `${repository}#${number}`;
  }

  private files(change: Change) {
    const { repository, number } = this.pullRequest(change);
    return this.github.pullRequestFiles(repository, number);
  }

  private pullRequest(change: Change): PullRequestRef {
    if (!change.pullRequest) throw new Error("Not a pull request's Change");
    return change.pullRequest;
  }
}

/** Keeps each Change's viewed state where its source does: GitHub for pull requests. */
export class ViewedFilesBySource implements ViewedFiles {
  constructor(
    private readonly local: ViewedFiles,
    private readonly github: ViewedFiles
  ) {}

  viewed(change: Change): Promise<ReadonlySet<string>> {
    return this.of(change).viewed(change);
  }

  setViewed(change: Change, paths: string[], viewed: boolean): Promise<void> {
    return this.of(change).setViewed(change, paths, viewed);
  }

  forget(change: Change): Promise<void> {
    return this.of(change).forget(change);
  }

  private of(change: Change): ViewedFiles {
    return change.pullRequest ? this.github : this.local;
  }
}
