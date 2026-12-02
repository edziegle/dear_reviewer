# Dependencies

## Gate

`mise run check`: the package, the docs lint, and every test, as CI runs them. The integration tests need a display, so in the sandbox run `xvfb-run -a mise run check`.

`mise run audit-deps` lists the advisories in each npm lockfile. It reports only, and isn't part of the gate: in CI, advisories show as a warning on the run, not a failed check.

## Cooldown

7 days.

## Ecosystems

| Ecosystem      | Directory           | Enforcement                                             | Holds and lockstep groups      |
| -------------- | ------------------- | ------------------------------------------------------- | ------------------------------ |
| npm            | `/`                 | persisted: `.npmrc` `min-release-age`                   | none                           |
| npm            | `extension/`        | persisted: `extension/.npmrc` `min-release-age`         | the three groups below         |
| npm            | `tools/vsce`        | persisted: `tools/vsce/.npmrc` `min-release-age`        | none                           |
| npm            | `tools/ovsx`        | persisted: `tools/ovsx/.npmrc` `min-release-age`        | none                           |
| GitHub Actions | `.github/workflows` | persisted: `.pinact.yaml` `min_age.value`               | none                           |
| mise           | `/`                 | persisted: `mise.toml` `[settings] minimum_release_age` | VSCodium, Node and Vale, below |

`min-release-age` needs npm 11.10 or later. Run npm through mise, as the tasks do: the Node in `mise.toml` includes npm 11, and an npm from another Node install can be older and ignore the setting.

`mise.lock` covers macOS and Linux, on arm64 and x64: lock a new platform with `mise lock --platform`.

Holds and lockstep groups:

- **The VS Code floor.** `engines.vscode` in `extension/package.json`, `@types/vscode`, and VSCodium in `mise.toml` move together, and only when the floor is raised. `@types/vscode` takes the newest release at or below the floor, in a `~` range: 1.134 while the floor is 1.135, which has no release of its own.
- **The floor's Node.** The `@types/node` major is the Node in the floor's Electron, 24 for VS Code 1.135. The major of `node` in `mise.toml` follows it, so the unit tests run on the Node the extension host has.
- **Tree-sitter.** `web-tree-sitter` and the grammar packages that `extension/src/grammars.json` names are pinned to exact versions. A grammar moves only to a release built for the ABI that the runtime supports, and the grammars' unit tests show its whitespace-sensitive constructs still get no mark (ADR 0048).
- **Vale.** Held at 3.24.0 since 2026-12-01. From 3.25.1 to 3.28.1, `vale sync` stops on the first package that `.vale.ini` names, with "'RedHat' is not a valid URL or the directory doesn't exist", and 3.25.0 has no macOS build. Unblocked by a Vale release whose `vale sync` gets the packages by name, or by naming each package in `.vale.ini` by its URL. 3.28.1 also adds a `RedHat.Using` warning in ADR 0013.

## Commits

Conventional Commits, checked by commitlint and read by `release-please`, which releases `extension/`. Use `fix(deps):` when what ships in the `.vsix` changes: `markdown-it` and `sanitize-html`, and `web-tree-sitter` and the grammar packages, whose WASM files are bundled although they're development dependencies. Use `chore(deps-dev):` for the rest of `extension/`'s development dependencies, and `chore(deps):` for the root, `tools/`, actions and mise tools, as Dependabot does.

## Declined tools

- `zizmor` and `actionlint` in CI (2026-12-01).
- `mise lock --check` in CI (2026-12-01).
- `mise audit` in CI (2026-12-01).
