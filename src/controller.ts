import type * as vscode from 'vscode';
import * as path from 'node:path';
import { homedir } from 'node:os';
import { readFile, stat } from 'node:fs/promises';
import { ignored, scanPackage } from './discovery';
import { outcome } from './runner';

function children(items: vscode.TestItemCollection) {
    const array: vscode.TestItem[] = [];
    items.forEach(item => array.push(item));
    return array;
}

async function traceVersion(file: string) {
    try {
        const info = await stat(file, { bigint: true });
        if (info.isFile() && info.size > 0) return [info.ino, info.mtimeNs, info.size].join('/');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
}

export function registerController(
    context: vscode.ExtensionContext,
    v: typeof vscode,
    runSui: typeof import('./runner').runSui,
    active: Set<AbortController>,
) {
    function position(source: string, offset: number) {
        const lines = source.slice(0, offset).split(/\r\n?|\n/);
        return new v.Position(lines.length - 1, lines[lines.length - 1].length);
    }

    const controller = v.tests.createTestController('suiMoveTests', 'Sui Move');
    const debugTag = new v.TestTag('suiMoveTests.function');
    const { workspace } = v;
    let generation = 0;
    let timer: NodeJS.Timeout | undefined;
    context.subscriptions.push(controller, { dispose() {
        clearTimeout(timer);
        generation++;
        active.forEach(c => c.abort());
    } });

    async function index(manifest: vscode.Uri) {
        const folder = v.Uri.joinPath(manifest, '..');
        const toml = await readFile(manifest.fsPath, 'utf8');
        const section = toml.split(/^\s*\[package\]\s*(?:#.*)?$/m)[1]?.split(/^\s*\[/m)[0];
        const label = section?.match(/^\s*name\s*=\s*["']([^"']+)/m)?.[1] || path.basename(folder.fsPath);
        const pkg = controller.createTestItem(folder.toString(), label, manifest);
        pkg.description = workspace.asRelativePath(manifest, true);
        for (const { file, source, tests } of await scanPackage(folder.fsPath)) {
            const uri = v.Uri.file(file);
            for (const test of tests) {
                const moduleId = pkg.id + '#' + test.module;
                let mod = pkg.children.get(moduleId);
                if (!mod) {
                    mod = controller.createTestItem(moduleId, test.module, uri);
                    pkg.children.add(mod);
                }
                const item = controller.createTestItem(moduleId + '::' + test.name, test.name, uri);
                item.tags = [debugTag];
                item.range = new v.Range(position(source, test.start), position(source, test.end));
                mod.children.add(item);
            }
        }
        return pkg;
    }

    async function refresh() {
        clearTimeout(timer);
        const version = ++generation;
        const manifests = await workspace.findFiles('**/Move.toml', '**/{build,.git,node_modules}/**');
        const packages: vscode.TestItem[] = [];
        for (const manifest of manifests) {
            if (version !== generation) return;
            if (manifest.scheme !== 'file') continue;
            try {
                const pkg = await index(manifest);
                if (pkg.children.size) packages.push(pkg);
            } catch (error) {
                console.warn('Sui Move discovery:', manifest.fsPath, error);
            }
        }
        if (version === generation) controller.items.replace(packages);
    }
    function schedule(uri?: vscode.Uri) {
        if (uri && uri.path.split('/').some(part => ignored.has(part))) return;
        clearTimeout(timer);
        timer = setTimeout(() => void refresh(), 300);
    }
    const watcher = workspace.createFileSystemWatcher('**/{Move.toml,*.move}');
    controller.refreshHandler = refresh;
    context.subscriptions.push(watcher, watcher.onDidCreate(schedule), watcher.onDidDelete(schedule),
        watcher.onDidChange(schedule), workspace.onDidChangeWorkspaceFolders(() => schedule()),
        v.commands.registerCommand('suiMoveTests.refresh', refresh));

    async function replay(run: vscode.TestRun, source: vscode.Uri, filter: string, trace: string,
        previous: string | undefined, signal: AbortSignal) {
        try {
            const current = await traceVersion(trace);
            if (signal.aborted) return;
            if (!current || current === previous) throw new Error('No fresh trace at ' + trace);
            run.appendOutput('Trace: ' + trace + '\r\n');
            const started = await v.debug.startDebugging(workspace.getWorkspaceFolder(source), {
                type: 'move-debug', request: 'launch', name: 'Debug ' + filter,
                source: source.fsPath, traceInfo: filter, stopOnEntry: true,
            });
            if (!started) throw new Error('Move Trace Debugger did not start.');
        } catch (error) {
            run.appendOutput(String(error) + '\r\n');
            void v.window.showErrorMessage('Cannot debug ' + filter + '. ' + String(error));
        }
    }

    async function execute(request: vscode.TestRunRequest, token: vscode.CancellationToken, debug = false) {
        if (debug) {
            if (request.include?.length !== 1 || !request.include[0].tags.some(tag => tag.id === debugTag.id)) {
                void v.window.showInformationMessage('Select one Move test function to debug.');
                return;
            }
            if (!v.extensions.getExtension('mysten.move-trace-debug')) {
                void v.window.showErrorMessage('Install or enable Move Trace Debugger (mysten.move-trace-debug) to debug tests.');
                return;
            }
        }
        const run = controller.createTestRun(request);
        const abort = new AbortController();
        active.add(abort);
        const cancellation = token.onCancellationRequested(() => abort.abort());
        const runCancellation = run.token.onCancellationRequested(() => abort.abort());
        const included = request.include && new Set(request.include.map(i => i.id));
        const excluded = new Set(request.exclude?.map(i => i.id));
        const jobs: { pkg: vscode.TestItem; tests: vscode.TestItem[]; filter?: string }[] = [];
        try {
            for (const pkg of children(controller.items)) {
                if (excluded.has(pkg.id)) continue;
                const whole = !included || included.has(pkg.id);
                const modules = children(pkg.children);
                const all = modules.flatMap(m => children(m.children));
                if (whole && ![...modules, ...all].some(i => excluded.has(i.id))) {
                    jobs.push({ pkg, tests: all });
                    continue;
                }
                for (const mod of modules) {
                    if (excluded.has(mod.id)) continue;
                    const tests = children(mod.children);
                    if ((whole || included?.has(mod.id)) && !tests.some(t => excluded.has(t.id))) {
                        jobs.push({ pkg, tests, filter: mod.label + '::' });
                    } else {
                        for (const t of tests) {
                            if (!excluded.has(t.id) && (whole || included?.has(mod.id) || included?.has(t.id)))
                                jobs.push({ pkg, tests: [t], filter: mod.label + '::' + t.label });
                        }
                    }
                }
            }
            for (const job of jobs) job.tests.forEach(t => run.enqueued(t));
            for (const { pkg, tests, filter } of jobs) {
                if (abort.signal.aborted || token.isCancellationRequested || run.token.isCancellationRequested) {
                    tests.forEach(t => run.skipped(t));
                    continue;
                }
                const cwd = path.dirname(pkg.uri!.fsPath);
                const config = workspace.getConfiguration('suiMoveTests', pkg.uri);
                const color = config.get<boolean>('colorOutput', true);
                const setting = config.get<string>('executable', 'sui');
                const executable = setting.startsWith('~/') ? path.join(homedir(), setting.slice(2)) : setting;
                tests.forEach(t => run.started(t));
                run.appendOutput(cwd + ' > sui move test ' + (debug ? '--trace full ' : '') + (filter || '') + '\r\n');
                try {
                    if (!workspace.isTrusted) throw new Error('Trust this workspace before running Sui.');
                    const trace = debug && filter ? path.join(cwd, 'traces', filter.replace(/:/g, '_') + '.json.zst') : undefined;
                    const previous = trace && await traceVersion(trace);
                    if (abort.signal.aborted) {
                        tests.forEach(t => run.skipped(t));
                        continue;
                    }
                    const report = await runSui(executable, cwd, filter, abort.signal, line => run.appendOutput(line), color, debug);
                    if (report.error && !abort.signal.aborted) run.appendOutput(report.error + '\r\n');
                    for (const t of tests) {
                        if (abort.signal.aborted) { run.skipped(t); continue; }
                        const result = outcome(report, t.parent!.label + '::' + t.label);
                        if (result.state === 'passed') run.passed(t);
                        else run[result.state](t, new v.TestMessage(result.message));
                    }
                    // A failed assertion still produces a useful trace. Keep its test verdict
                    // independent of whether VS Code can start the replay.
                    if (trace && filter && !report.error && report.results.has(filter) && !abort.signal.aborted) {
                        await replay(run, tests[0].uri!, filter, trace, previous, abort.signal);
                    }
                } catch (error) {
                    tests.forEach(t => run.errored(t, new v.TestMessage(String(error))));
                }
            }
        } finally {
            cancellation.dispose();
            runCancellation.dispose();
            active.delete(abort);
            run.end();
        }
    }
    context.subscriptions.push(controller.createRunProfile('Run Sui Move Tests', v.TestRunProfileKind.Run, execute, true));
    context.subscriptions.push(controller.createRunProfile('Debug Sui Move Test', v.TestRunProfileKind.Debug,
        (request, token) => execute(request, token, true), true, debugTag));
    return refresh();
}
