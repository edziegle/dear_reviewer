// The Inbox: the Changes waiting for the Reviewer, in groups, each marked
// while it opens and once it is open. The Dashboard lists them (ADR 0032);
// the Inbox keeps the shape of a tree's data, which the tests read.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import {
  GitHubClient,
  NotSignedInError,
  PullRequestSummary,
  SignInRejectedError,
} from "./github/client";
import type { Change } from "./changeWorkspace";
import {
  authoredStateLook,
  authoredStates,
  noStateIcon,
} from "./authoredStates";
import { setContext } from "./context";
import { conversationName } from "./conversationName";
import { branchesAhead, LocalBranch } from "./localBranches";
import type { LocalClone } from "./repositories";
import { isUnreachable, messageOf } from "./errors";
import { teamNotes } from "./github/teamReviews";

export type { LocalClone } from "./repositories";

export type InboxNode =
  | { kind: "group"; label: string; children: InboxNode[]; count: number }
  | { kind: "problem"; message: string; action?: vscode.Command }
  | {
      kind: "pullRequest";
      pullRequest: PullRequestSummary;
      /** Set in Authored by me, whose rows show the pull request's states. */
      authoredByMe?: boolean;
    }
  | { kind: "localBranch"; branch: LocalBranch & LocalClone };

export class InboxTree implements vscode.TreeDataProvider<InboxNode> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  /** The latest load, which the tree shows. */
  private loading: Promise<InboxNode[]> | undefined;
  /** The number of the load started last; earlier loads are superseded. */
  private latestLoad = 0;
  /** The loads not finished yet, the latest and any it superseded. */
  private readonly inFlight = new Set<Promise<InboxNode[]>>();
  /** The pull requests and branches being opened, by their conversation name. */
  private readonly opening = new Set<string>();
  /**
   * The pull requests the Reviewer just reviewed, by `pullRequestKey`, and
   * until when the Inbox shows them as reviewed while GitHub's search still
   * lists them as awaiting review, since its index lags behind.
   */
  private readonly justReviewed = new Map<string, number>();
  /**
   * My pull requests, by `pullRequestKey`, whose unknown mergeability a
   * later refresh was due to pick up, so each gets one until it's known.
   */
  private readonly mergeabilityRechecked = new Set<string>();
  private laterRefresh: NodeJS.Timeout | undefined;
  /** What the latest load said about the Reviewer's setup. */
  private welcome: Welcome = "none";

  constructor(
    private readonly github: GitHubClient,
    private readonly repositories: () => Promise<string[]>,
    /** Whether the Reviewer stopped watching a repository that would otherwise be listed. */
    private readonly anyStopped: () => Promise<boolean>,
    private readonly localClones: () => Promise<LocalClone[]>,
    private readonly avatars: Avatars,
    /** The head commit the last Brief for a local Change's conversation covered. */
    private readonly lastBriefed: (conversation: string) => string | undefined,
    /** The Changes open in any window. */
    private readonly openChanges: () => Change[]
  ) {}

  /**
   * Opens the pull request or branch of this node, marking it in the
   * Inbox, and with progress, while `open` runs.
   */
  async opened<T>(
    node: InboxNode,
    title: string,
    open: () => Promise<T>
  ): Promise<T> {
    const key = keyOf(node);
    if (key) this.opening.add(key);
    this.changed.fire();
    try {
      return await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title },
        open
      );
    } finally {
      if (key) this.opening.delete(key);
      this.changed.fire();
    }
  }

  /**
   * Moves the pull request from Awaiting my review to Reviewed by me straight
   * away, once the Reviewer submitted a Review, and loads the Inbox again
   * later, once GitHub's search has caught up with the Review.
   */
  reviewed(pullRequest: { repository: string; number: number }): void {
    this.justReviewed.set(
      pullRequestKey(pullRequest),
      Date.now() + keepReviewed
    );
    this.changed.fire();
    this.refreshIn(refreshAfterReview);
  }

  /**
   * Loads the Inbox again shortly, as another window closed a Change, perhaps
   * by submitting a Review there, which this window's Inbox wasn't told of.
   * The pull request itself says whether a Review answered it, however far
   * GitHub's search lags. Closes close together make one load.
   */
  changeClosedElsewhere(): void {
    this.refreshIn(refreshAfterClose);
  }

  /** Loads the Inbox again in this many milliseconds, instead of any later refresh due. */
  private refreshIn(delay: number): void {
    clearTimeout(this.laterRefresh);
    this.laterRefresh = setTimeout(() => {
      this.laterRefresh = undefined;
      void this.refresh();
    }, delay);
  }

  /**
   * Loads the Inbox again shortly when GitHub doesn't know yet whether one of
   * my pull requests merges cleanly, as after a push, since it works that
   * out only once asked. Once per pull request until it knows.
   */
  private recheckMergeability(authored: PullRequestSummary[]): void {
    const unknown = new Set(
      authored.filter((pr) => pr.mergeable === "unknown").map(pullRequestKey)
    );
    for (const key of this.mergeabilityRechecked)
      if (!unknown.has(key)) this.mergeabilityRechecked.delete(key);
    const fresh = [...unknown].filter(
      (key) => !this.mergeabilityRechecked.has(key)
    );
    if (fresh.length === 0 || this.laterRefresh) return;
    for (const key of fresh) this.mergeabilityRechecked.add(key);
    this.refreshIn(refreshForMergeability);
  }

  /** Runs any later refresh due now, and waits until no load is in flight. */
  async settled(): Promise<void> {
    if (this.laterRefresh) {
      clearTimeout(this.laterRefresh);
      this.laterRefresh = undefined;
      void this.refresh();
    }
    while (this.inFlight.size > 0) await Promise.allSettled(this.inFlight);
  }

  dispose(): void {
    clearTimeout(this.laterRefresh);
  }

  /** Shows afresh which pull requests and branches are open, without reloading. */
  redraw(): void {
    this.changed.fire();
  }

  /** Reloads the Inbox from GitHub and the local clones. */
  async refresh(): Promise<void> {
    const loading = this.startLoad();
    this.changed.fire();
    await loading;
  }

  /**
   * The groups as the Inbox shows them once the latest load is in, and
   * whether it found the Reviewer signed out or without repositories. The
   * Dashboard lists them from here.
   */
  async contents(): Promise<{ groups: InboxNode[]; welcome: Welcome }> {
    const groups = await this.getChildren();
    return { groups, welcome: this.welcome };
  }

  async getChildren(node?: InboxNode): Promise<InboxNode[]> {
    if (!node)
      return this.withJustReviewed(await (this.loading ?? this.startLoad()));
    if (node.kind === "group") return node.children;
    return [];
  }

  async getTreeItem(node: InboxNode): Promise<vscode.TreeItem> {
    if (node.kind === "problem") {
      const item = new vscode.TreeItem(node.message);
      item.iconPath = new vscode.ThemeIcon("error");
      item.tooltip = node.action
        ? `${node.message}\n\nClick to ${node.action.title.toLowerCase()}.`
        : node.message;
      item.command = node.action;
      return item;
    }
    if (node.kind === "group") {
      const item = new vscode.TreeItem(
        node.label,
        vscode.TreeItemCollapsibleState.Expanded
      );
      item.description = String(node.count);
      return item;
    }
    if (node.kind === "localBranch") {
      const { branch } = node;
      const ahead = `${branch.commitsAhead} commit${branch.commitsAhead === 1 ? "" : "s"} ahead`;
      const briefed = this.lastBriefed(
        conversationName({
          kind: "branch",
          branch: branch.name,
          repository: branch.clone,
        })
      );
      const changedSinceReview =
        briefed !== undefined && briefed !== branch.headSha;
      const item = new vscode.TreeItem(branch.name);
      item.description = [
        branch.repository,
        ahead,
        ...(changedSinceReview ? ["new commits since your Review"] : []),
        ...this.openState(node),
      ].join(" · ");
      item.tooltip = new vscode.MarkdownString(
        [
          `**${escapeMarkdown(branch.name)}**`,
          `${branch.repository}, ${ahead} of ${escapeMarkdown(branch.main)}`,
          escapeMarkdown(branch.clone),
          ...(changedSinceReview
            ? [
                `New commits since your last Review, whose Brief covered ${briefed.slice(0, 7)}`,
              ]
            : []),
        ].join("\n\n")
      );
      item.iconPath = new vscode.ThemeIcon("git-branch");
      item.contextValue = "localBranch";
      item.command = {
        title: "Open Branch",
        command: "dearReviewer.openLocalBranch",
        arguments: [node],
      };
      return item;
    }
    const pr = node.pullRequest;
    const item = new vscode.TreeItem(pr.title);
    const changedSinceReview =
      pr.lastReviewedSha !== undefined && pr.lastReviewedSha !== pr.headSha;
    const states = node.authoredByMe ? authoredStates(pr) : [];
    // The checks already say when they failed.
    const stateLooks = states
      .filter((state) => state !== "checksFailed")
      .map((state) => authoredStateLook(state, pr));
    item.description = [
      `${pr.repository} #${pr.number}`,
      ...teamNotes(pr),
      ...(pr.checks ? [`checks ${pr.checks}`] : []),
      ...stateLooks.map((look) => look.description),
      ...(changedSinceReview ? ["new commits since your Review"] : []),
      ...this.openState(node),
    ].join(" · ");
    item.tooltip = new vscode.MarkdownString(
      [
        `**${escapeMarkdown(pr.title)}**`,
        `${pr.repository} #${pr.number} by ${pr.author.login}`,
        pr.checks ? `Checks ${pr.checks}` : "No checks",
        ...stateLooks.map((look) => escapeMarkdown(look.tooltip)),
        ...(changedSinceReview
          ? [
              `New commits since your last Review, at ${pr.lastReviewedSha!.slice(0, 7)}`,
            ]
          : []),
      ].join("\n\n")
    );
    if (node.authoredByMe) {
      const look = states[0] && authoredStateLook(states[0], pr);
      item.iconPath = look
        ? new vscode.ThemeIcon(look.icon, new vscode.ThemeColor(look.color))
        : new vscode.ThemeIcon(noStateIcon);
    } else
      item.iconPath =
        (await this.avatars.file(pr.author.avatarUrl)) ??
        new vscode.ThemeIcon("account");
    item.contextValue = "pullRequest";
    item.command = {
      title: "Open Pull Request",
      command: "dearReviewer.openPullRequest",
      arguments: [node],
    };
    return item;
  }

  /** "opening…" while the node's Change opens, "open" once it is. */
  openState(node: InboxNode): string[] {
    const key = keyOf(node);
    if (!key) return [];
    if (this.opening.has(key)) return ["opening…"];
    return this.openChanges().some((change) => change.conversation === key)
      ? ["open"]
      : [];
  }

  private startLoad(): Promise<InboxNode[]> {
    const loading = this.load();
    this.loading = loading;
    this.inFlight.add(loading);
    const done = () => void this.inFlight.delete(loading);
    loading.then(done, done);
    return loading;
  }

  /** Loads the Inbox, and sets its context keys unless a later load superseded this one. */
  private async load(): Promise<InboxNode[]> {
    const thisLoad = ++this.latestLoad;
    const superseded = () => thisLoad !== this.latestLoad;
    const repositories = await this.repositories();
    if (!superseded())
      await setContext("dearReviewer.hasRepositories", repositories.length > 0);
    const loaded = await this.fetch(repositories);
    if (superseded()) return loaded.nodes;
    if (loaded.awaitingMyReview)
      this.forgetReviewedOnceSearchHasCaughtUp([
        ...loaded.awaitingMyReview,
        ...(loaded.reviewedByMyTeam ?? []),
      ]);
    if (loaded.authoredByMe) this.recheckMergeability(loaded.authoredByMe);
    if (loaded.signedIn !== undefined)
      await setContext("dearReviewer.signedIn", loaded.signedIn);
    this.welcome = loaded.welcome;
    // VS Code only shows the welcome message while the view is empty.
    await showWelcome(loaded.welcome);
    return loaded.nodes;
  }

  private async fetch(repositories: string[]): Promise<InboxLoad> {
    if (repositories.length === 0)
      return {
        nodes: [],
        welcome: (await this.anyStopped()) ? "allStopped" : "noRepositories",
      };
    const localBranches = this.loadLocalBranches();
    try {
      const inbox = await this.github.inbox(repositories);
      return {
        nodes: [
          pullRequestGroup(awaitingMyReview, inbox.awaitingMyReview),
          pullRequestGroup(authoredByMe, inbox.authoredByMe, {
            authoredByMe: true,
          }),
          pullRequestGroup(reviewedByMe, inbox.reviewedByMe),
          // Only when a teammate answered a Team request, so it isn't an empty group for a Reviewer on no team.
          ...(inbox.reviewedByMyTeam.length > 0
            ? [pullRequestGroup(reviewedByMyTeam, inbox.reviewedByMyTeam)]
            : []),
          ...(await localBranches),
        ],
        signedIn: true,
        welcome: "none",
        awaitingMyReview: inbox.awaitingMyReview,
        authoredByMe: inbox.authoredByMe,
        reviewedByMyTeam: inbox.reviewedByMyTeam,
      };
    } catch (err) {
      if (err instanceof NotSignedInError)
        return {
          nodes: [],
          signedIn: false,
          welcome: "signedOut",
        };
      const unreachable = isUnreachable(err);
      const action: vscode.Command =
        err instanceof SignInRejectedError
          ? { title: "Sign In to GitHub", command: "dearReviewer.signIn" }
          : {
              title: unreachable ? "Retry" : "Refresh the Dashboard",
              command: "dearReviewer.refreshInbox",
            };
      return {
        nodes: [
          {
            kind: "problem",
            message: unreachable
              ? "Couldn't reach GitHub to load the Dashboard. Check the connection, then retry."
              : `Couldn't load the Dashboard: ${messageOf(err)}`,
            action,
          },
          ...(await localBranches),
        ],
        welcome: "none",
      };
    }
  }

  private forgetReviewedOnceSearchHasCaughtUp(
    awaiting: PullRequestSummary[]
  ): void {
    const listed = new Set(awaiting.map(pullRequestKey));
    for (const [key, until] of this.justReviewed)
      if (!listed.has(key) || until < Date.now()) this.justReviewed.delete(key);
  }

  /** The groups, with the pull requests just reviewed moved from Awaiting my review to Reviewed by me. */
  private withJustReviewed(nodes: InboxNode[]): InboxNode[] {
    const reviewed = (node: InboxNode) =>
      node.kind === "pullRequest" &&
      (this.justReviewed.get(pullRequestKey(node.pullRequest)) ?? 0) >=
        Date.now();
    // From Awaiting my review, and from Reviewed by my team, which the Reviewer's Review answers as well.
    const unreviewed = (node: InboxNode) =>
      node.kind === "group" &&
      (node.label === awaitingMyReview || node.label === reviewedByMyTeam);
    // As a plain Reviewed by me row, which says nothing of the Team request.
    const moved = nodes.flatMap((node) =>
      unreviewed(node) && node.kind === "group"
        ? node.children.filter(reviewed).map((child) => {
            if (child.kind !== "pullRequest") return child;
            const {
              reviewedByTeam: _reviewedByTeam,
              requestedViaTeam: _requestedViaTeam,
              ...pullRequest
            } = child.pullRequest;
            return { ...child, pullRequest };
          })
        : []
    );
    if (moved.length === 0) return nodes;
    return (
      nodes
        .map((node) => {
          if (node.kind !== "group") return node;
          if (unreviewed(node)) {
            const children = node.children.filter((child) => !reviewed(child));
            return { ...node, children, count: children.length };
          }
          if (node.label === reviewedByMe) {
            const children = [...moved, ...node.children];
            return { ...node, children, count: children.length };
          }
          return node;
        })
        // Reviewed by my team shows only while it holds a pull request.
        .filter(
          (node) =>
            !(
              node.kind === "group" &&
              node.label === reviewedByMyTeam &&
              node.children.length === 0
            )
        )
    );
  }

  /** The "Local branches" group, if any Inbox repository has a local clone. */
  private async loadLocalBranches(): Promise<InboxNode[]> {
    const clones = await this.localClones();
    if (clones.length === 0) return [];
    const children: InboxNode[] = [];
    let count = 0;
    const found = await Promise.all(
      clones.map((local) =>
        branchesAhead(local.clone, local.repository).then(
          (branches) => ({ local, branches }),
          (err: unknown) => ({ local, err })
        )
      )
    );
    for (const result of found) {
      if ("err" in result) {
        const message = messageOf(result.err);
        children.push({
          kind: "problem",
          message: `Couldn't list the branches of ${result.local.repository}: ${message}`,
          action: {
            title: "Locate the clone",
            command: "dearReviewer.locateClone",
            arguments: [result.local.repository],
          },
        });
        continue;
      }
      for (const branch of result.branches) {
        children.push({
          kind: "localBranch",
          branch: { ...branch, ...result.local },
        });
        count++;
      }
    }
    return [{ kind: "group", label: "Local branches", children, count }];
  }
}

/** A load of the Inbox, and what it says about the Reviewer's setup. */
interface InboxLoad {
  nodes: InboxNode[];
  /** Unknown when GitHub failed otherwise than for want of a sign-in. */
  signedIn?: boolean;
  welcome: Welcome;
  awaitingMyReview?: PullRequestSummary[];
  authoredByMe?: PullRequestSummary[];
  reviewedByMyTeam?: PullRequestSummary[];
}

/** How long after a Review the Inbox loads again, once search has caught up. */
const refreshAfterReview = 20_000;
/** How long after GitHub didn't know a pull request's mergeability the Inbox loads again. */
const refreshForMergeability = 10_000;
/** How long after a Change closed in another window the Inbox loads again, so closes close together make one load. */
const refreshAfterClose = 1_000;
/** How long the Inbox at most shows a reviewed pull request as reviewed against search. */
const keepReviewed = 120_000;

export const awaitingMyReview = "Awaiting my review";
export const authoredByMe = "Authored by me";
export const reviewedByMe = "Reviewed by me";
export const reviewedByMyTeam = "Reviewed by my team";

function pullRequestKey(pullRequest: {
  repository: string;
  number: number;
}): string {
  return `${pullRequest.repository.toLowerCase()}#${pullRequest.number}`;
}

/** The conversation name of the Change a pull request or branch opens as. */
function keyOf(node: InboxNode): string | undefined {
  if (node.kind === "pullRequest")
    return conversationName({
      kind: "pullRequest",
      pullRequest: node.pullRequest,
    });
  if (node.kind === "localBranch")
    return conversationName({
      kind: "branch",
      branch: node.branch.name,
      repository: node.branch.clone,
    });
}

function pullRequestGroup(
  label: string,
  pullRequests: PullRequestSummary[],
  { authoredByMe = false } = {}
): InboxNode {
  return {
    kind: "group",
    label,
    count: pullRequests.length,
    children: pullRequests.map((pullRequest) => ({
      kind: "pullRequest",
      pullRequest,
      ...(authoredByMe && { authoredByMe }),
    })),
  };
}

export type Welcome = "signedOut" | "noRepositories" | "allStopped" | "none";

/** Which welcome message the empty Inbox view shows (see package.json). */
function showWelcome(welcome: Welcome): Thenable<unknown> {
  return setContext("dearReviewer.inboxWelcome", welcome);
}

/** Avatars downloaded once into the extension's storage, for tree icons. */
export class Avatars {
  constructor(
    private readonly github: GitHubClient,
    /** Where the avatars are kept. */
    readonly dir: string
  ) {}

  async file(url: string): Promise<vscode.Uri | undefined> {
    if (!url) return;
    const file = path.join(
      this.dir,
      crypto.createHash("sha256").update(url).digest("hex").slice(0, 16)
    );
    if (!fs.existsSync(file)) {
      try {
        const bytes = await this.github.image(url);
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(file, bytes);
      } catch {
        return;
      }
    }
    return vscode.Uri.file(file);
  }
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!<>|]/g, "\\$&");
}
