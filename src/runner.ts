import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';

const resultPattern = /^\s*\[\s*(PASS|FAIL|TIMEOUT)\s*\]\s+(\S+::\S+::\S+)\s*$/;
const colors = { PASS: 92, FAIL: 91, TIMEOUT: 93 } as const;

export function parseResult(line: string) {
    const match = resultPattern.exec(stripVTControlCharacters(line));
    return match && { name: match[2], passed: match[1] === 'PASS' };
}

// Keep Sui's text styling, but never forward other terminal commands.
function displayLine(raw: string, plain: string): string {
    const unstyled = raw.replace(/\x1b\[[\d;:]*m/g, '');
    if (unstyled === plain && raw !== plain) {
        return raw;
    }
    const match = resultPattern.exec(plain);
    if (!match) return plain;
    const status = match[1] as keyof typeof colors;
    return plain.replace(status, '\x1b[1;' + colors[status] + 'm' + status + '\x1b[0m');
}

export interface Report {
    results: Map<string, boolean>;
    details: Map<string, string>;
    diagnostic: string;
    error?: string;
}

export function outcome(report: Report, name: string) {
    const passed = report.results.get(name);
    if (passed) return { state: 'passed' } as const;
    if (passed === false) return { state: 'failed', message: report.details.get(name) || name + ' failed. See test output.' } as const;
    const message = report.error || ('Sui returned no result for ' + name + '. Refresh saved tests and check the CLI output.');
    return { state: 'errored', message: message + '\n' + report.diagnostic } as const;
}

// Sui 1.86 loads a client even for local Move tests. Supply a keyless
// configuration only when none exists, keeping HOME and the Move cache intact.
let fallback: Promise<string> | undefined;
const pending = new Set<Promise<unknown>>();

export async function withClientConfig<T>(run: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
    const operation = clientEnvironment().then(run);
    pending.add(operation);
    try {
        return await operation;
    } finally {
        pending.delete(operation);
    }
}

export async function disposeClientConfig() {
    await Promise.allSettled(pending);
    const current = fallback;
    fallback = undefined;
    if (current) await rm(await current, { recursive: true, force: true });
}

async function clientEnvironment(): Promise<NodeJS.ProcessEnv> {
    const dir = process.env.SUI_CONFIG_DIR ?? join(homedir(), '.sui', 'sui_config');
    try {
        await access(join(dir, 'client.yaml'));
        return process.env;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    // Share initialization even when several test runs start together.
    fallback ??= createFallback().catch(error => {
        fallback = undefined;
        throw error;
    });
    return { ...process.env, SUI_CONFIG_DIR: await fallback };
}

async function createFallback(): Promise<string> {
    const temp = await mkdtemp(join(tmpdir(), 'sui-move-test-'));
    try {
        const store = join(temp, 'empty.keystore');
        await writeFile(store, '[]', { mode: 0o600 });
        const config = [
            'keystore:',
            '  File: ' + JSON.stringify(store),
            'envs:',
            '  - alias: mainnet',
            '    rpc: "https://fullnode.mainnet.sui.io:443"',
            'active_env: mainnet'
        ];
        await writeFile(join(temp, 'client.yaml'), config.join('\n'), { mode: 0o600 });
        return temp;
    } catch (error) {
        await rm(temp, { recursive: true, force: true });
        throw error;
    }
}

export function runSui(executable: string, cwd: string, filter: string | undefined,
    signal: AbortSignal, output: (line: string) => void, color = true, trace = false): Promise<Report> {
    const report: Report = { results: new Map(), details: new Map(), diagnostic: '' };
    const args = ['move', 'test'];
    if (trace) args.push('--trace', 'full');
    if (filter) args.push(filter);
    return withClientConfig(env => new Promise<Report>(resolve => {
        if (color) {
            // Sui's status labels and Move compiler diagnostics use separate color controls.
            env = { ...env, CLICOLOR_FORCE: '1', COLOR_MODE: 'ANSI' };
            delete env.NO_COLOR;
        }
        const child = spawn(executable, args, { cwd, env, shell: false, stdio: 'pipe' });
        // EOF alone can accept Sui's default "yes" to creating a wallet.
        child.stdin.on('error', () => { /* The CLI may exit without reading stdin. */ });
        child.stdin.end('n\n');
        let timer: NodeJS.Timeout | undefined;
        function stop() {
            child.kill();
            timer ??= setTimeout(() => child.kill('SIGKILL'), 2000);
        }
        signal.addEventListener('abort', stop, { once: true });
        if (signal.aborted) stop();
        let setup = false;
        for (const stream of [child.stdout, child.stderr]) {
            let module = '', failing = '';
            createInterface({ input: stream, crlfDelay: Infinity }).on('line', raw => {
                const line = stripVTControlCharacters(raw).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
                if (setup) return;
                if (/no sui config found|recovery phrase|secret phrase|mnemonic|create (?:a )?(?:new )?client config|generated new keypair/i.test(line)) {
                    setup = true;
                    report.error = 'Sui setup or sensitive output detected. Configure Sui separately in a terminal.';
                    stop();
                    return;
                }
                output((color ? displayLine(raw, line) : line) + '\r\n');
                report.diagnostic = (report.diagnostic + line + '\n').slice(-4000);
                const result = parseResult(line);
                if (result) report.results.set(result.name, result.passed);
                const heading = /^Failures in (.+):$/.exec(line);
                if (heading) module = heading[1];
                const test = /^┌─+\s+(\S+)/.exec(line);
                if (module && test) failing = module + '::' + test[1];
                if (failing) {
                    report.details.set(failing, ((report.details.get(failing) || '') + line + '\n').slice(0, 12000));
                    if (line.startsWith('└')) failing = '';
                }
            });
        }
        child.on('error', error => {
            report.error = 'Cannot run ' + executable + '. Check suiMoveTests.executable and package directory. ' + error.message;
        });
        child.on('close', (code, reason) => {
            clearTimeout(timer);
            signal.removeEventListener('abort', stop);
            if (code !== 0 && !report.error && ![...report.results.values()].includes(false)) {
                report.error = 'Sui build or command failed (' + (reason || code) + '). See test output.';
            }
            resolve(report);
        });
    }));
}
