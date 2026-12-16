import * as assert from "assert";
import * as fs from "fs";
import * as vscode from "vscode";
import {
  addByName,
  addFromFolder,
  configure,
  inbox,
  inboxEntry,
  locateClone,
  openFromInbox,
  refreshInbox,
  requestsToGitHub,
  searchedRepositories,
  serveGitHub,
  setToken,
  stopWatching,
  watchAgain,
} from "../../github";
import {
  closeChange,
  foldersAddedSince,
  gitIn,
  workspaceFolders,
  worktreesOf,
} from "../../reviewer";
import { pickUpElsewhere } from "../handoff";
import { keepUserSettings } from "../settings";

const viewer = { login: "reviewer", token: "test-token" };

// A window without the Reviewer's folders, as the review window is.
describe("Repositories remembered from other windows", () => {
  keepUserSettings();
  const handoff = pickUpElsewhere();
  const pullRequest = {
    repository: handoff.repository,
    number: handoff.number,
    title: "Restructure pkg",
    author: "alice",
    reviewRequested: ["reviewer"],
  };

  async function showInbox() {
    await serveGitHub({ viewer, pullRequests: [structuredClone(pullRequest)] });
    await refreshInbox();
    return inbox();
  }

  /** Opens the pull request from the Inbox, or the entry given, and gives the folders it added. */
  async function openThePullRequest(entry?: ReturnType<typeof inboxEntry>) {
    const before = workspaceFolders();
    await openFromInbox(
      entry ?? inboxEntry(await showInbox(), "Restructure pkg")
    );
    return foldersAddedSince(before);
  }

  /** What the Inbox asked GitHub, apart from what saved conversations and viewed files ask. */
  async function inboxRequests() {
    return (await requestsToGitHub()).filter(
      (r) =>
        !/\bquery (PullRequestState|PullRequestFiles)\b/.test(
          String((r.body as { query?: string })?.query)
        )
    );
  }

  async function closeThePullRequest(added: { path: string }[]) {
    const head = gitIn(added[1].path, "rev-parse", "HEAD");
    const base = gitIn(added[0].path, "rev-parse", "HEAD");
    await closeChange({
      repository: handoff.clone,
      base,
      head,
      pullRequest: { repository: handoff.repository, number: handoff.number },
    });
  }

  before(async () => {
    await configure({ repositories: [] });
    await vscode.workspace
      .getConfiguration("dearReviewer")
      .update("localClones", {}, vscode.ConfigurationTarget.Global);
    await setToken(viewer.token);
  });

  it("keeps a repository stopped in another window stopped, until watched again", async () => {
    assert.deepStrictEqual(await showInbox(), []);
    assert.deepStrictEqual(await inboxRequests(), []);

    await watchAgain(handoff.repository);

    await showInbox();
    assert.deepStrictEqual(await searchedRepositories(), ["acme/api"]);
  });

  it("lists them in the Inbox, with no settings", async () => {
    assert.ok(
      !workspaceFolders().some((f) => f.path === handoff.clone),
      "precondition: the clone isn't open here"
    );

    const groups = await showInbox();

    assert.deepStrictEqual(await searchedRepositories(), ["acme/api"]);
    assert.ok(inboxEntry(groups, "Restructure pkg"));
  });

  it("opens their pull requests in the remembered clone", async () => {
    const added = await openThePullRequest();

    assert.strictEqual(added.length, 2, JSON.stringify(workspaceFolders()));
    const worktrees = worktreesOf(handoff.clone).map((w) => w.path);
    for (const folder of added) assert.ok(worktrees.includes(folder.path));
    await closeThePullRequest(added);
  });

  it("stops watching a repository when the Reviewer asks", async () => {
    await stopWatching(handoff.repository);

    assert.deepStrictEqual(await showInbox(), []);
    // Refreshing also asks for the state of pull requests with a saved
    // conversation, which earlier suites left, and the Change the last test
    // closed can still load its viewed files; the Inbox itself asks nothing.
    assert.deepStrictEqual(await inboxRequests(), []);
  });

  it("still opens a pull request of a stopped repository in its clone", async () => {
    await watchAgain(handoff.repository);
    const entry = inboxEntry(await showInbox(), "Restructure pkg");
    await stopWatching(handoff.repository);

    const added = await openThePullRequest(entry);

    assert.strictEqual(added.length, 2, JSON.stringify(workspaceFolders()));
    await closeThePullRequest(added);
    await watchAgain(handoff.repository);
  });

  it("asks where a clone that is gone is, and remembers the folder the Reviewer picks", async () => {
    const copy = `${handoff.clone}-copy`;
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(handoff.clone, copy, { recursive: true });
    assert.strictEqual(await locateClone(handoff.repository, copy), copy);
    fs.rmSync(copy, { recursive: true, force: true });

    assert.deepStrictEqual(
      await openThePullRequest(),
      [],
      "nothing opens while the clone is unknown"
    );

    assert.strictEqual(
      await locateClone(handoff.repository, handoff.clone),
      handoff.clone
    );

    const added = await openThePullRequest();
    assert.strictEqual(added.length, 2, JSON.stringify(workspaceFolders()));
    await closeThePullRequest(added);
  });

  it("won't take a folder that isn't a clone of the repository", async () => {
    assert.strictEqual(
      await locateClone(handoff.repository, handoff.otherRepository),
      undefined
    );
  });

  it("adds the repository of a folder, watching it again if stopped", async () => {
    await stopWatching(handoff.repository);
    assert.deepStrictEqual(await showInbox(), []);

    assert.strictEqual(await addFromFolder(handoff.clone), handoff.repository);

    await showInbox();
    assert.deepStrictEqual(await searchedRepositories(), ["acme/api"]);
  });

  it("adds a repository by owner/name, without a clone or a setting", async () => {
    assert.strictEqual(await addByName("acme/web"), "acme/web");

    await showInbox();
    assert.deepStrictEqual(await searchedRepositories(), [
      "acme/api",
      "acme/web",
    ]);
    assert.deepStrictEqual(
      vscode.workspace
        .getConfiguration("dearReviewer")
        .inspect<string[]>("repositories")?.globalValue,
      [],
      "the Repositories setting is left alone"
    );
    await stopWatching("acme/web");
  });
});
