/** The `webviewSection` that the `when` clauses of the Dashboard's pull request row menu test for. */
export const pullRequestRowSection = "pullRequest";

/**
 * What a pull request row in the Dashboard sets as its `data-vscode-context`:
 * VS Code shows the row's menu items by its section, and passes the whole
 * context to the item's command, so the command knows which row it is.
 */
export interface PullRequestRowContext {
  webviewSection: typeof pullRequestRowSection;
  pullRequestId: string;
  preventDefaultContextMenuItems: true;
}

export function pullRequestRowContext(id: string): PullRequestRowContext {
  return {
    webviewSection: pullRequestRowSection,
    pullRequestId: id,
    preventDefaultContextMenuItems: true,
  };
}

/** The id of the pull request row a menu item was chosen on, from the context VS Code passed its command. */
export function rowOfMenuContext(context: unknown): string | undefined {
  if (typeof context !== "object" || context === null) return undefined;
  const id = (context as { pullRequestId?: unknown }).pullRequestId;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/** The URL, if it is a web page's, the only kind a pull request's link may open. */
export function webPage(url: string | undefined): string | undefined {
  return url !== undefined && /^https?:\/\//i.test(url) ? url : undefined;
}
