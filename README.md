# Sui Move Test Adapter

[![Tests on main](https://img.shields.io/github/actions/workflow/status/Saw-mon-and-Natalie/sui-move-test-adapter/tests.yml?branch=main&label=tests)](https://github.com/Saw-mon-and-Natalie/sui-move-test-adapter/actions/workflows/tests.yml)
[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code-Marketplace-007ACC)](https://marketplace.visualstudio.com/items?itemName=Saw-mon-and-Natalie.sui-move-test-adapter)

Run Sui Move unit tests in VS Code's **Testing** view. Keep Mysten Move installed for language support. This adapter uses the built-in Testing API and needs no Test Explorer converter.

## Install and run

1. Install VS Code 1.90 or newer and the Sui CLI. The adapter uses your existing Sui client configuration when available. If client.yaml is missing, it supplies a temporary configuration with the mainnet build environment and an empty keystore shared by all test runs in the same VS Code extension host session. No wallet setup is needed. The temporary directory is removed when the extension deactivates.
2. Search for **Sui Move Test Adapter** in Extensions or run `code --install-extension Saw-mon-and-Natalie.sui-move-test-adapter`. For a local build, choose **Extensions → … → Install from VSIX…** and select the generated VSIX.
3. Open a trusted folder containing one or more Move.toml files. Multi-root workspaces are supported. If the editor cannot find Sui on PATH, set `"suiMoveTests.executable": "~/.local/bin/sui"` in Settings JSON. Use a path to the executable without flags.
4. Save your files. Open **Testing** (beaker icon), expand a package and module, and click a test to open its declaration. Run a function from its gutter or use the tree to run a function, module, package or all tests. Use the stop button to cancel. Open **Test Results** for command output.

Test Results preserves Sui and Move compiler colors. Plain PASS, FAIL and TIMEOUT labels are highlighted in green, red and yellow. VS Code's terminal theme determines the shades. Set `"suiMoveTests.colorOutput": false` for plain output. The default overrides NO_COLOR only for the Sui subprocess.

Discovery reads saved .move files under sources/ and tests/ without invoking Sui. It skips build, .git, node_modules and nested package contents. Changes trigger a debounced refresh. Use **Sui Move Tests: Refresh** from the Command Palette to rescan manually.

## Debug a test

Install or enable [Move Trace Debugger](https://marketplace.visualstudio.com/items?itemName=mysten.move-trace-debug). Save the file, set a breakpoint and choose **Debug Test** for one function in the gutter or Testing view. No launch.json is needed. The adapter runs `sui move test --trace full <qualified-name>` and opens the recorded execution, including for a failing assertion. Step through the replay and inspect locals after the test finishes. Package, module and multiple-test selections support Run only.

Sui writes compressed traces beside Move.toml under `traces/`. For example, `example::demo::works` produces `traces/example__demo__works.json.zst`. Test Results shows the selected path. Substring matches can produce additional files. Repeating a debug run can overwrite traces. The adapter leaves them in place and skips replay if the selected trace is missing or unchanged. Keep `build/` available for source maps during replay. Add `/traces/` to the package's .gitignore to keep local execution data out of Git.

## How runs work

A whole package runs once with `sui move test` in its directory. A module uses a qualified prefix ending in `::`. Individual functions use their full qualified names. Partial selections may require several CLI calls. **Sui filters by substring**, so additional tests (even excluded ones) can execute. Their output remains visible. Only exact selected names receive status updates. Sui evaluates expected failures. Cancellation skips unfinished selections.

## Troubleshooting

- **Missing tests** — Check workspace trust, file locations and saved changes. The scanner recognizes qualified braced and semicolon modules with test or random_test attributes. It is a lexical scanner and does not resolve address aliases, conditional compilation or legacy address blocks. Compare with `sui move test --list` in the package directory.
- **No gutter icons** — Enable `testing.gutterEnabled` and open the saved test file. Refresh the Testing view.
- **Errors or missing results** — Check Test Results for CLI setup, dependency resolution, compilation errors and name mismatches. The adapter expects Sui's text output (tested with 1.86.1). A different CLI format may require parser changes. Test commands can update package build files and locks as usual.

## Development

Use Bun and Node 22 or newer. Install dependencies with `bun install --frozen-lockfile`.

- `bun test` runs the tests directly against TypeScript source.
- `bun run test` compiles TypeScript and runs the same tests under Node.
- `bun run package` compiles TypeScript and builds a VSIX with vsce.

To include the real CLI comparison, set `SUI_FIXTURE` to an absolute path to a disposable, passing Move package and optionally set `SUI_BIN` to the Sui executable before running `bun run test`. Use an isolated HOME with the required Move dependencies cached. This runs both listing and the entire package. Without the variable the suite uses local fixtures, a fake process and a simulated Testing API.

For a manual smoke test, run `bun run compile` and launch `code --extensionDevelopmentPath="$PWD" /path/to/package`. Check navigation, gutter buttons, a failing assertion, cancellation, and adding or removing a saved test.
