const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { discover, scanPackage } = require('#adapter/discovery');
const { parseResult, outcome, runSui, withClientConfig, disposeClientConfig } = require('#adapter/runner');

test.afterEach(disposeClientConfig);

test('attributes, ranges, nested comments, quoted text and module boundaries', () => {
    const source = fs.readFileSync(path.join(__dirname, 'fixtures/example.move'), 'utf8');
    const tests = discover(source);
    assert.deepEqual(tests.map(t => t.module + '::' + source.slice(t.start,t.end)),
        ['example::one::first','example::one::first_more','example::two::second']);
    assert.deepEqual(discover('module a::b; #[test_only] fun f() {} #[test] fun g() {}').map(t => t.name), ['g']);
});

test('ANSI, timeout and anchored exact names', () => {
    assert.deepEqual(parseResult('\x1b[32m[ PASS    ]\x1b[0m a::b::foo_more'), {name:'a::b::foo_more',passed:true});
    assert.equal(parseResult('[ TIMEOUT ] a::b::foo').passed, false);
    assert.equal(parseResult('log [ FAIL ] a::b::foo'), null);
    assert.equal(parseResult('a::b::foo: test'), null);
});

test('process streams, failures, extra matches, errors and cancellation', async t => {
    const cwd = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'adapter test '));
    t.after(() => fs.rmSync(cwd, {recursive:true,force:true}));
    const exe = path.join(cwd, 'fake sui');
    fs.writeFileSync(exe, `#!/usr/bin/env node
const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2,4), ['move','test']);
switch (process.argv[4]) {
    case '--trace':
        assert.deepEqual(process.argv.slice(5), ['full','a::b::foo']);
        console.log('[ PASS ] a::b::foo');
        break;
    case 'hang': setInterval(() => {}, 500); console.log('ready'); break;
    case 'compile': console.error('syntax error'); process.exitCode=1; break;
    case 'setup': console.log('Recov\\x1b[31mery phrase'); console.log('hidden'); break;
    default:
        console.log('[ PASS    ] a::b::foo_more');
        console.log('[ FAIL    ] a::b::bar');
        console.log('[ TIMEOUT ] a::b::slow');
        console.log('\\x1b[2Jno cursor control');
        console.error('\\x1b[36mcompiler message\\x1b[0m');
        console.log('Failures in a::b:');
        console.log('┌── bar ──────');
        console.log('│ \\x1b[31mabort 42\\x1b[0m');
        console.error('stderr');
        process.exitCode=1;
}`, {mode:0o755});
    const controller = new AbortController();
    let output = '';
    const run = filter => runSui(exe,cwd,filter,controller.signal,line => {
        output += line;
        if (line.includes('ready')) controller.abort();
    });
    const traced = await runSui(exe,cwd,'a::b::foo',controller.signal,()=>{},true,true);
    assert.equal(traced.results.get('a::b::foo'),true);
    const report = await run();
    assert.match(output,/stderr\r\n/);
    for (const [label, code] of [['PASS',92], ['FAIL',91], ['TIMEOUT',93]]) {
        assert.ok(output.includes('\x1b[1;' + code + 'm' + label + '\x1b[0m'));
    }
    assert.ok(output.includes('\x1b[36mcompiler message\x1b[0m\r\n'));
    assert.ok(!output.includes('\x1b[2J'));
    assert.doesNotMatch(report.diagnostic + report.details.get('a::b::bar'), /\x1b/);
    let plain = '';
    const uncolored = await runSui(exe,cwd,undefined,controller.signal,line => plain += line,false);
    assert.doesNotMatch(plain,/\x1b/);
    assert.deepEqual(uncolored.results,report.results);
    assert.equal(outcome(report,'a::b::foo').state,'errored');
    assert.equal(outcome(report,'a::b::foo_more').state,'passed');
    assert.match(outcome(report,'a::b::bar').message,/abort 42/);
    assert.match(outcome(await run('compile'),'foo').message,/build.*\nsyntax error/);
    assert.match((await run('setup')).error,/setup/);
    assert.doesNotMatch(output,/hidden/);
    assert.match((await runSui(exe+'missing',cwd,undefined,controller.signal,()=>{})).error,/ENOENT/);
    await run('hang');
    assert.ok(controller.signal.aborted);
});

test('compare saved discovery with Sui --list and full run', {skip:!process.env.SUI_FIXTURE}, async () => {
    const cwd = process.env.SUI_FIXTURE;
    const executable = process.env.SUI_BIN || 'sui';
    const files = await scanPackage(cwd);
    const names = files.flatMap(f => f.tests.map(t => t.module+'::'+t.name)).sort();
    const list = await withClientConfig(async env => require('node:child_process').execFileSync(executable,['move','test','--list'],
        {env, cwd, encoding:'utf8',input:'n\n',stdio:['pipe','pipe','ignore']}));
    assert.deepEqual(names,Array.from(list.matchAll(/^(\S+): test\s*$/gm),m=>m[1]).sort());
    assert.ok(names.length);
    let output = '';
    const report = await runSui(executable,cwd,undefined,new AbortController().signal,line => output += line);
    assert.match(output,/\x1b\[[\d;]+mPASS/);
    assert.doesNotMatch(report.diagnostic,/\x1b/);
    assert.deepEqual([...report.results.keys()].sort(),names);
    assert.ok([...report.results.values()].every(Boolean));
});

test('session shares one fallback across concurrent runs and preserves existing settings', async t => {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'config test '));
    const original = process.env.SUI_CONFIG_DIR;
    t.after(() => {
        if (original === undefined) delete process.env.SUI_CONFIG_DIR;
        else process.env.SUI_CONFIG_DIR = original;
        fs.rmSync(dir, {recursive:true,force:true});
    });
    process.env.SUI_CONFIG_DIR = dir;
    const getDir = () => withClientConfig(async env => env.SUI_CONFIG_DIR);
    const [temp, concurrent] = await Promise.all([getDir(), getDir()]);
    assert.equal(concurrent,temp);
    await assert.rejects(withClientConfig(async env => {
        assert.equal(env.SUI_CONFIG_DIR,temp);
        assert.notEqual(temp,dir);
        assert.equal(fs.readFileSync(path.join(temp,'empty.keystore'),'utf8'),'[]');
        assert.match(fs.readFileSync(path.join(temp,'client.yaml'),'utf8'),/active_env: mainnet/);
        throw new Error('simulated failure');
    }), /simulated failure/);
    assert.equal(await getDir(),temp);
    assert.deepEqual(fs.readdirSync(dir),[]);
    fs.writeFileSync(path.join(dir,'client.yaml'),'existing');
    await withClientConfig(async env => assert.equal(env.SUI_CONFIG_DIR,dir));
    await disposeClientConfig();
    assert.equal(fs.existsSync(temp),false);
    assert.equal(fs.readFileSync(path.join(dir,'client.yaml'),'utf8'),'existing');
});
