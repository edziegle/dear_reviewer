import * as assert from "assert";
import * as vscode from "vscode";
import {
  clickDashboard,
  closeEveryChange,
  renderedDashboard,
  showDashboard,
  type DashboardState,
} from "../dashboard";
import {
  configure,
  refreshInbox,
  serveGitHub,
  setToken,
  type FakePullRequest,
} from "../github";
import {
  catchErrors,
  catchLinks,
  eventually,
  releaseErrors,
  releaseLinks,
} from "../reviewer";

const viewer = { login: "reviewer", token: "test-token" };
const settingKeys = ["githubApiUrl", "repositories", "localClones"];
const command = "dearReviewer.viewPullRequestOnGitHub";

const waiting: FakePullRequest = {
  repository: "acme/menu",
  number: 61,
  title: "Cache the token",
  author: "bob",
  reviewRequested: ["reviewer"],
  reviewRequestedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
  headSha: "aaaa",
};
const authored: FakePullRequest = {
  repository: "acme/menu",
  number: 62,
  title: "Add retries to the client",
  author: "reviewer",
  headSha: "bbbb",
};

interface MenuItem {
  command: string;
  when?: string;
}

function menus(): Record<string, MenuItem[]> {
  return vscode.extensions.getExtension("edziegle.dear-reviewer")!.packageJSON
    .contributes.menus as Record<string, MenuItem[]>;
}

/** Every pull request row the Dashboard lists, from every list. */
function pullRequestRows(d: DashboardState) {
  return [
    ...(d.waiting ?? []),
    ...(d.ignored ?? []),
    ...(d.dependencyUpdates ?? []),
    ...(d.authored ?? []),
    ...(d.reviewed ?? []),
    ...(d.teamReviewed ?? []),
  ];
}

const listsOf = (d: DashboardState) => ({
  inProgress: d.inProgress.map((c) => c.id),
  waiting: d.waiting?.map((p) => p.id),
  authored: d.authored?.map((p) => p.id),
  next: d.next,
});

describe("Dashboard: View on GitHub in a pull request row's menu, run with the row's data-vscode-context as VS Code passes it", () => {
  const found = new Map<string, unknown>();
  let opened: string[];

  before(async () => {
    await closeEveryChange();
    const config = vscode.workspace.getConfiguration("dearReviewer");
    for (const key of settingKeys)
      found.set(key, config.inspect(key)?.globalValue);
    await configure({ repositories: ["acme/menu"] });
    await setToken(viewer.token);
    await serveGitHub({
      viewer,
      pullRequests: [waiting, authored].map((p) => structuredClone(p)),
    });
    await refreshInbox();
    await showDashboard();
    await eventually(async () => {
      const d = await renderedDashboard();
      assert.strictEqual(d.loading, false);
      assert.deepStrictEqual(
        pullRequestRows(d).map((p) => p.name),
        ["acme/menu #61", "acme/menu #62"]
      );
    });
  });

  beforeEach(async () => {
    opened = await catchLinks();
  });

  afterEach(async () => {
    await releaseLinks();
    await releaseErrors();
  });

  after(async () => {
    const config = vscode.workspace.getConfiguration("dearReviewer");
    for (const key of settingKeys)
      await config.update(
        key,
        found.get(key),
        vscode.ConfigurationTarget.Global
      );
  });

  it("gives every pull request row a menu that names the row, and offers View on GitHub only on those rows of the Dashboard", async () => {
    const d = await renderedDashboard();
    for (const row of pullRequestRows(d))
      assert.deepStrictEqual(row.menu, {
        webviewSection: "pullRequest",
        pullRequestId: row.id,
        preventDefaultContextMenuItems: true,
      });
    assert.deepStrictEqual(menus()["webview/context"], [
      {
        command,
        when: "webviewId == 'dearReviewer.dashboard' && webviewSection == 'pullRequest'",
        group: "navigation",
      },
    ]);
  });

  it("keeps the command out of the Command Palette", () => {
    assert.ok(
      menus().commandPalette.some(
        (item) => item.command === command && item.when === "false"
      )
    );
  });

  for (const [list, pullRequest] of [
    ["Waiting on you", waiting],
    ["Your pull requests", authored],
  ] as const)
    it(`opens the page of a pull request in ${list}, without opening it as a Change or moving any row`, async () => {
      const before = await renderedDashboard();
      const row = pullRequestRows(before).find(
        (p) => p.name === `${pullRequest.repository} #${pullRequest.number}`
      )!;

      await vscode.commands.executeCommand(command, {
        webview: "dearReviewer.dashboard",
        ...row.menu,
      });

      assert.deepStrictEqual(opened, [
        `https://github.com/${pullRequest.repository}/pull/${pullRequest.number}`,
      ]);
      const after = await renderedDashboard();
      assert.deepStrictEqual(listsOf(after), listsOf(before));
      assert.deepStrictEqual(after.inProgress, []);
    });

  it("opens the same page from the row's View on GitHub link, for a keyboard user", async () => {
    const before = await renderedDashboard();
    const row = before.waiting![0];

    await clickDashboard({ type: "viewOnGitHub", id: row.id });

    await eventually(async () =>
      assert.deepStrictEqual(opened, [
        `https://github.com/${waiting.repository}/pull/${waiting.number}`,
      ])
    );
    const after = await renderedDashboard();
    assert.deepStrictEqual(listsOf(after), listsOf(before));
  });

  it("says so, and opens nothing, for a row the Dashboard no longer lists", async () => {
    const errors = await catchErrors();
    const row = (await renderedDashboard()).waiting![0];

    await vscode.commands.executeCommand(command, {
      ...row.menu,
      pullRequestId: "pull request acme/menu#99",
    });

    assert.deepStrictEqual(opened, []);
    assert.deepStrictEqual(
      errors.map((e) => e.message),
      [
        "That pull request is no longer in the Dashboard. It may have merged, closed or left your lists.",
      ]
    );
  });
});
