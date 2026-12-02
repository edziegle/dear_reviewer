import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Change } from "../../src/openChanges";
import type { PullRequestFiles } from "../../src/github/client";
import { GitHubViewedFiles, LocalViewedFiles } from "../../src/viewedFiles";

function changeOf(id: string, conversation: string): Change {
  return {
    id,
    repository: "/repo",
    mergeBase: "base",
    headSha: id,
    baseDir: `/changes/${id}/base`,
    headDir: `/changes/${id}/head`,
    conversation,
  };
}

describe("A local Change's viewed files", () => {
  let dir: string;
  let viewedFiles: LocalViewedFiles;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "viewed-files-"));
    viewedFiles = new LocalViewedFiles(dir);
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("are kept by its branch, so they outlive the Change's stopping", async () => {
    const change = changeOf("abc", "branch:/repo:feature");
    await viewedFiles.setViewed(change, ["a.py", "b.py"], true);

    await viewedFiles.forget();

    const reopened = changeOf("xyz", "branch:/repo:feature");
    assert.deepStrictEqual(
      [...(await viewedFiles.viewed(reopened))],
      ["a.py", "b.py"]
    );
  });

  it("are not shared with another branch", async () => {
    await viewedFiles.setViewed(changeOf("abc", "one"), ["a.py"], true);
    assert.deepStrictEqual(
      [...(await viewedFiles.viewed(changeOf("xyz", "two")))],
      []
    );
  });

  it("go once the branch is over", async () => {
    await viewedFiles.setViewed(changeOf("abc", "one"), ["a.py"], true);
    viewedFiles.forgetConversation("one");
    assert.deepStrictEqual(
      [...(await viewedFiles.viewed(changeOf("abc", "one")))],
      []
    );
  });
});

function pullRequestChange(number: number): Change {
  return {
    ...changeOf(`pr${number}`, `pr:acme/api#${number}`),
    pullRequest: { repository: "acme/api", number },
  };
}

/**
 * A GitHub whose answers lag its marks: a mark lands when `land` is called,
 * and its answers show what has landed only once `catchUp` is called.
 */
class LaggingGitHub {
  private readonly taken = new Map<number, Map<string, boolean>>();
  private readonly shown = new Map<number, Map<string, boolean>>();
  private readonly onTheWay: {
    resolve: () => void;
    reject: (error: Error) => void;
  }[] = [];

  constructor(private readonly paths: string[]) {}

  pullRequestFiles = async (
    _repository: string,
    number: number
  ): Promise<PullRequestFiles> => {
    const shown = this.shown.get(number) ?? new Map<string, boolean>();
    return {
      id: `PR_${number}`,
      files: this.paths.map((path) => ({
        path,
        viewed: shown.get(path) ?? false,
      })),
    };
  };

  setFilesViewed = (
    pullRequestId: string,
    paths: string[],
    viewed: boolean
  ): Promise<void> => {
    const number = Number(pullRequestId.slice("PR_".length));
    return new Promise((resolve, reject) =>
      this.onTheWay.push({
        resolve: () => {
          const taken = this.taken.get(number) ?? new Map<string, boolean>();
          for (const p of paths) taken.set(p, viewed);
          this.taken.set(number, taken);
          resolve();
        },
        reject,
      })
    );
  };

  /** Takes the oldest mark still on its way. */
  async land(): Promise<void> {
    this.onTheWay.shift()!.resolve();
    await settle();
  }

  /** Turns down the oldest mark still on its way. */
  async turnDown(error: Error): Promise<void> {
    this.onTheWay.shift()!.reject(error);
    await settle();
  }

  catchUp(): void {
    for (const [number, taken] of this.taken)
      this.shown.set(number, new Map(taken));
  }

  /** A change made elsewhere, such as on github.com, shown at once. */
  setElsewhere(number: number, path: string, viewed: boolean): void {
    for (const state of [this.taken, this.shown]) {
      const files = state.get(number) ?? new Map<string, boolean>();
      files.set(path, viewed);
      state.set(number, files);
    }
  }
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("A pull request's viewed files", () => {
  const change = pullRequestChange(7);
  let github: LaggingGitHub;
  let now: number;
  let viewedFiles: GitHubViewedFiles;

  const viewed = async (of = change) =>
    [...(await viewedFiles.viewed(of))].sort();

  beforeEach(() => {
    github = new LaggingGitHub(["a.py", "b.py", "c.py"]);
    now = 1_000_000;
    viewedFiles = new GitHubViewedFiles(github, () => now);
  });

  it("count a mark while it is still on its way to GitHub", async () => {
    void viewedFiles.setViewed(change, ["a.py"], true);
    await settle();

    assert.deepStrictEqual(await viewed(), ["a.py"]);
  });

  it("count a mark GitHub has taken but doesn't show yet", async () => {
    const marking = viewedFiles.setViewed(change, ["a.py"], true);
    await settle();
    await github.land();
    await marking;

    assert.deepStrictEqual(await viewed(), ["a.py"]);
  });

  it("drop a mark GitHub turns down, and pass on its error", async () => {
    const marking = viewedFiles.setViewed(change, ["a.py"], true);
    await settle();
    const turnedDown = assert.rejects(marking, /Forbidden/);
    await github.turnDown(new Error("Forbidden"));

    await turnedDown;
    assert.deepStrictEqual(await viewed(), []);
  });

  it("follow GitHub again once its answer shows the mark", async () => {
    const marking = viewedFiles.setViewed(change, ["a.py"], true);
    await settle();
    await github.land();
    await marking;
    github.catchUp();
    assert.deepStrictEqual(await viewed(), ["a.py"]);

    github.setElsewhere(7, "a.py", false);

    assert.deepStrictEqual(await viewed(), []);
  });

  it("follow GitHub again a minute after it took the mark, even if it never shows it", async () => {
    const marking = viewedFiles.setViewed(change, ["a.py"], true);
    await settle();
    await github.land();
    await marking;

    now += 59_000;
    assert.deepStrictEqual(await viewed(), ["a.py"]);
    now += 1_000;
    assert.deepStrictEqual(await viewed(), []);
  });

  it("keep counting a mark on its way, however long it takes", async () => {
    void viewedFiles.setViewed(change, ["a.py"], true);
    await settle();

    now += 10 * 60_000;

    assert.deepStrictEqual(await viewed(), ["a.py"]);
  });

  it("keep the later of two marks of a file, whichever lands last", async () => {
    const marking = viewedFiles.setViewed(change, ["a.py"], true);
    const unmarking = viewedFiles.setViewed(change, ["a.py"], false);
    await settle();
    assert.deepStrictEqual(await viewed(), []);

    await github.land();
    await github.land();
    await Promise.all([marking, unmarking]);

    assert.deepStrictEqual(await viewed(), []);
  });

  it("keep a later mark when an earlier one is turned down", async () => {
    const marking = viewedFiles.setViewed(change, ["a.py"], true);
    const unmarking = viewedFiles.setViewed(change, ["a.py"], false);
    await settle();
    github.setElsewhere(7, "a.py", true);

    const turnedDown = assert.rejects(marking, /Forbidden/);
    await github.turnDown(new Error("Forbidden"));
    await turnedDown;

    assert.deepStrictEqual(await viewed(), []);
    await github.land();
    await unmarking;
  });

  it("are not shared between pull requests", async () => {
    void viewedFiles.setViewed(change, ["a.py"], true);
    await settle();

    assert.deepStrictEqual(await viewed(pullRequestChange(8)), []);
  });
});
