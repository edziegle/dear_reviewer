import * as assert from "assert";
import {
  pullRequestRowContext,
  pullRequestRowSection,
  rowOfMenuContext,
  webPage,
} from "../../src/dashboard/rowMenu";

describe("The Dashboard's pull request row menu", () => {
  it("marks a pull request row for the menu, without the webview's Cut, Copy and Paste", () => {
    assert.deepStrictEqual(pullRequestRowContext("pull request acme/api#7"), {
      webviewSection: pullRequestRowSection,
      pullRequestId: "pull request acme/api#7",
      preventDefaultContextMenuItems: true,
    });
  });

  it("reads back the row a menu item was chosen on, from the context VS Code passes", () => {
    assert.strictEqual(
      rowOfMenuContext({
        webview: "dearReviewer.dashboard",
        ...pullRequestRowContext("pull request acme/api#7"),
      }),
      "pull request acme/api#7"
    );
  });

  it("finds no row when the command is run without a row's context", () => {
    for (const context of [
      undefined,
      null,
      "pull request acme/api#7",
      {},
      { webviewSection: pullRequestRowSection },
      { pullRequestId: 7 },
      { pullRequestId: "" },
    ])
      assert.strictEqual(rowOfMenuContext(context), undefined, String(context));
  });

  it("opens only a web page", () => {
    assert.strictEqual(
      webPage("https://github.com/acme/api/pull/7"),
      "https://github.com/acme/api/pull/7"
    );
    assert.strictEqual(
      webPage("HTTP://ghe.example/acme/api/pull/7"),
      "HTTP://ghe.example/acme/api/pull/7"
    );
    for (const url of [
      undefined,
      "",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "command:workbench.action.quit",
      "github.com/acme/api/pull/7",
    ])
      assert.strictEqual(webPage(url), undefined, String(url));
  });
});
