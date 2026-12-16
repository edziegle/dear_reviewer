// Manage Repositories: one quick pick listing every repository that feeds
// the Dashboard, with where it comes from and where it is cloned, where the
// Reviewer stops watching one, watches it again, or adds another (ADR 0010).

import * as path from "path";
import * as vscode from "vscode";
import { Repositories } from "./repositories";
import {
  describeRow,
  KnownRepository,
  problemAdding,
  same,
  typedRepository,
} from "./repositoryStore";

/** What a caller (a test) asks of Manage Repositories without the quick pick. */
export type ManageRequest =
  | { stopWatching: string }
  | { watchAgain: string }
  | { addFolder: string }
  | { addRepository: string };

type Step =
  | { kind: "actions"; repository: string }
  | { kind: "locate"; repository: string }
  | { kind: "settings" }
  | { kind: "addFolder" }
  | { kind: "addByName" }
  | { kind: "add"; repository: string };

/** A row: a repository, a way to add one, or a section's separator. */
interface Item extends vscode.QuickPickItem {
  known?: KnownRepository;
  step?: Step;
}

interface StepItem extends vscode.QuickPickItem {
  step: Step;
}

const buttons = {
  locate: {
    iconPath: new vscode.ThemeIcon("folder-opened"),
    tooltip: "Locate Clone…",
  },
  settings: {
    iconPath: new vscode.ThemeIcon("settings-gear"),
    tooltip: "Open Settings",
  },
  stop: {
    iconPath: new vscode.ThemeIcon("eye-closed"),
    tooltip: "Stop Watching",
  },
  watch: { iconPath: new vscode.ThemeIcon("eye"), tooltip: "Watch Again" },
};

export class ManageRepositories {
  constructor(
    private readonly repositories: Repositories,
    /** The Reviewer's own folders open in this window, not Dear Reviewer's. */
    private readonly ownFolders: () => readonly vscode.WorkspaceFolder[]
  ) {}

  /** Opens Manage Repositories, or does what a caller asked without it, giving the repository it changed. */
  async run(request?: ManageRequest): Promise<string | undefined> {
    if (request) return this.answer(request);
    let active: string | undefined;
    for (;;) {
      const step = await this.pick(active);
      if (!step) return;
      if (step.kind === "actions") {
        active = step.repository;
        const next = await this.actionsOf(step.repository);
        if (next && (await this.take(next)) === false) return;
        continue;
      }
      const changed = await this.take(step);
      if (changed === false) return;
      if (typeof changed === "string") active = changed;
    }
  }

  private async answer(request: ManageRequest): Promise<string | undefined> {
    if ("stopWatching" in request) {
      this.repositories.stopWatching(request.stopWatching);
      return request.stopWatching;
    }
    if ("watchAgain" in request) {
      this.repositories.watchAgain(request.watchAgain);
      return request.watchAgain;
    }
    if ("addRepository" in request) {
      const problem = problemAdding(
        request.addRepository,
        await this.repositories.known()
      );
      if (problem) {
        void vscode.window.showErrorMessage(problem);
        return;
      }
      this.repositories.addByName(request.addRepository.trim());
      return request.addRepository.trim();
    }
    return this.addFolder(request.addFolder);
  }

  /**
   * Takes a step out of the quick pick. Gives the repository it added or
   * located, true to show Manage Repositories again, or false to leave it.
   */
  private async take(step: Step): Promise<string | boolean> {
    switch (step.kind) {
      case "locate":
        await vscode.commands.executeCommand(
          "dearReviewer.locateClone",
          step.repository
        );
        return step.repository;
      case "settings":
        await vscode.commands.executeCommand(
          "workbench.action.openSettings",
          "dearReviewer.localClones"
        );
        return false;
      case "addFolder":
        return (await this.addFolder()) ?? true;
      case "addByName":
        return (await this.addByName()) ?? true;
      case "add":
        this.repositories.addByName(step.repository);
        return step.repository;
      case "actions":
        return true;
    }
  }

  /** Shows the quick pick until the Reviewer picks a step, or leaves it. */
  private async pick(active?: string): Promise<Step | undefined> {
    let known = await this.repositories.known();
    const pick = vscode.window.createQuickPick<Item>();
    pick.title = "Manage Repositories";
    pick.placeholder = "Filter repositories, or pick one for its actions";
    pick.matchOnDescription = true;
    pick.matchOnDetail = true;
    const render = () => {
      pick.items = itemsOf(known, pick.value);
      const focused = pick.items.find(
        (i) => i.known && active && same(i.known.repository, active)
      );
      if (focused) pick.activeItems = [focused];
    };
    render();
    let chosen: Step | undefined;
    const done = new Promise<void>((resolve) => {
      const listeners = [
        pick.onDidChangeValue(render),
        pick.onDidTriggerItemButton(async ({ item, button }) => {
          if (!item.known) return;
          const { repository } = item.known;
          active = repository;
          if (button === buttons.stop || button === buttons.watch) {
            if (button === buttons.stop)
              this.repositories.stopWatching(repository);
            else this.repositories.watchAgain(repository);
            known = await this.repositories.known();
            render();
            return;
          }
          chosen =
            button === buttons.settings
              ? { kind: "settings" }
              : { kind: "locate", repository };
          pick.hide();
        }),
        pick.onDidAccept(() => {
          const [item] = pick.selectedItems;
          chosen = item?.known
            ? { kind: "actions", repository: item.known.repository }
            : item?.step;
          if (!chosen) return;
          pick.hide();
        }),
        pick.onDidHide(() => {
          for (const listener of listeners) listener.dispose();
          pick.dispose();
          resolve();
        }),
      ];
    });
    pick.show();
    await done;
    return chosen;
  }

  /** The actions of one repository, for the keyboard: Escape goes back. */
  private async actionsOf(repository: string): Promise<Step | undefined> {
    const known = (await this.repositories.known()).find((k) =>
      same(k.repository, repository)
    );
    if (!known) return;
    const clone = known.clone?.fromLocalClones
      ? {
          label: "$(settings-gear) Open Settings",
          step: { kind: "settings" } as Step,
        }
      : {
          label: "$(folder-opened) Locate Clone…",
          step: { kind: "locate", repository } as Step,
        };
    const picked = await vscode.window.showQuickPick<StepItem>(
      [
        { ...clone, detail: describeRow(known).detail },
        known.stopped
          ? {
              label: "$(eye) Watch Again",
              step: { kind: "actions", repository },
            }
          : {
              label: "$(eye-closed) Stop Watching",
              step: { kind: "actions", repository },
            },
      ],
      { title: known.repository, placeHolder: describeRow(known).description }
    );
    if (!picked) return;
    if (picked.step.kind === "actions") {
      if (known.stopped) this.repositories.watchAgain(repository);
      else this.repositories.stopWatching(repository);
    }
    return picked.step;
  }

  private async addByName(): Promise<string | undefined> {
    const known = await this.repositories.known();
    const typed = await vscode.window.showInputBox({
      title: "Add by owner/name",
      prompt: "The GitHub repository, as owner/name",
      placeHolder: "acme/api",
      validateInput: (value) => problemAdding(value, known),
    });
    const repository = typed?.trim();
    if (!repository) return;
    this.repositories.addByName(repository);
    return repository;
  }

  /** Watches the GitHub repository of a folder, remembering the folder as its clone. */
  private async addFolder(folder?: string): Promise<string | undefined> {
    const chosen = folder ?? (await this.pickFolder());
    if (!chosen) return;
    const result = await this.repositories.rememberFolder(chosen);
    if ("repository" in result) return result.repository;
    const again = "Choose Another Folder…";
    const answer = vscode.window.showErrorMessage(result.problem, again);
    // A folder given by the caller gets no second try.
    if (folder !== undefined) return;
    return (await answer) === again ? this.addFolder() : undefined;
  }

  private async pickFolder(): Promise<string | undefined> {
    const title = "Add from Folder: a clone of a GitHub repository";
    const folders = this.ownFolders();
    if (folders.length > 0) {
      const browse = "Browse…";
      const picked = await vscode.window.showQuickPick<vscode.QuickPickItem>(
        [
          ...folders.map((f) => ({ label: f.name, description: f.uri.fsPath })),
          { label: browse },
        ],
        { title }
      );
      if (!picked) return;
      if (picked.label !== browse) return picked.description;
    }
    return (
      await vscode.window.showOpenDialog({
        title,
        canSelectFolders: true,
        canSelectFiles: false,
        openLabel: "Add to Dashboard",
      })
    )?.[0]?.fsPath;
  }
}

/** The quick pick's rows: Watching, Stopped, then the ways to add. */
function itemsOf(known: KnownRepository[], typed: string): Item[] {
  const rowOf = (k: KnownRepository): Item => ({
    label: k.repository,
    ...describeRow(k),
    known: k,
    buttons: [
      k.clone?.fromLocalClones ? buttons.settings : buttons.locate,
      k.stopped ? buttons.watch : buttons.stop,
    ],
  });
  const section = (label: string): Item => ({
    label,
    kind: vscode.QuickPickItemKind.Separator,
  });
  const watching = known.filter((k) => !k.stopped);
  const stopped = known.filter((k) => k.stopped);
  const direct = typedRepository(typed, known);
  const directRow: Item[] = direct
    ? [
        {
          label: `$(add) Add ${direct}`,
          description: "without a clone",
          alwaysShow: true,
          step: { kind: "add", repository: direct },
        },
      ]
    : [];
  return [
    ...(watching.length > 0
      ? [section("Watching"), ...watching.map(rowOf)]
      : []),
    ...(stopped.length > 0 ? [section("Stopped"), ...stopped.map(rowOf)] : []),
    section("Add"),
    ...directRow,
    {
      label: "$(folder-opened) Add from Folder…",
      description: "a clone of a GitHub repository",
      alwaysShow: true,
      step: { kind: "addFolder" },
    },
    {
      label: "$(repo) Add by owner/name…",
      description: "without a clone",
      alwaysShow: true,
      step: { kind: "addByName" },
    },
  ];
}

/** The Reviewer's own folders open in this window, not Change worktrees or the review window's home. */
export function ownFolders(storageDir: string): vscode.WorkspaceFolder[] {
  return (vscode.workspace.workspaceFolders ?? []).filter(
    (f) =>
      f.uri.scheme === "file" && !f.uri.fsPath.startsWith(storageDir + path.sep)
  );
}
