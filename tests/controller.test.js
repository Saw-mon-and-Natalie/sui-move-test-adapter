const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { registerController } = require('#adapter/controller');

class Items extends Map {
    constructor(parent) { super(); this.parent = parent; }
    add(item) { item.parent = this.parent; this.set(item.id,item); }
    replace(items) { this.clear(); items.forEach(item => this.add(item)); }
}
const file = fsPath => ({scheme:'file', fsPath, path:fsPath, toString:()=> 'file://' + fsPath});
const subscribe = () => ({dispose(){}});
const token = {onCancellationRequested:subscribe};

async function setup(t) {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'controller-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    const roots = ['a','b'].map(name => path.join(dir,name));
    for (const root of roots) {
        fs.mkdirSync(path.join(root,'tests'),{recursive:true});
        fs.writeFileSync(path.join(root,'Move.toml'),'[package]\nname = "example"');
        fs.copyFileSync(path.join(__dirname,'fixtures/example.move'),path.join(root,'tests/test.move'));
    }
    const calls = [], passed = [], failed = [], launches = [], messages = [];
    const controller = {
        items:new Items(),
        createTestItem(id,label,uri) {
            const item = {id,label,uri,tags:[]};
            item.children = new Items(item);
            return item;
        },
        createRunProfile(_,kind,fn) { this[kind === 1 ? 'execute' : 'debug'] = fn; },
        createTestRun:()=>({ token, started(){}, enqueued(){}, end(){}, appendOutput(){},
            passed:item=>passed.push(item.label), errored:assert.fail, failed:item=>failed.push(item.label), skipped(){} })
    };
    const api = {
        tests:{createTestController:()=>controller}, TestRunProfileKind:{Run:1,Debug:2},
        TestTag:class {}, TestMessage:class {},
        extensions:{getExtension:()=>({})},
        window:{showInformationMessage:m=>messages.push(m), showErrorMessage:m=>messages.push(m)},
        debug:{startDebugging:async(folder,config)=>{ launches.push([folder,config]); return true; }},
        Uri:{file,joinPath:(base,p)=>file(path.join(base.fsPath,p))},
        Range:class {constructor(start,end){this.start=start;this.end=end;}},
        Position:class {constructor(line,character){this.line=line;this.character=character;}},
        commands:{registerCommand:subscribe},
        workspace:{
            isTrusted:true, getWorkspaceFolder:uri=>path.dirname(path.dirname(uri.fsPath)), asRelativePath:uri=>uri.fsPath,
            createFileSystemWatcher:()=>({onDidCreate:subscribe,onDidChange:subscribe,onDidDelete:subscribe}),
            onDidChangeWorkspaceFolders:subscribe,
            findFiles:async()=>roots.map(root=>file(path.join(root,'Move.toml'))),
            getConfiguration:()=>({get:()=> 'sui'})
        }
    };
    const runSui = async (_,cwd,filter,signal,output,color,trace) => {
        if (trace) return controller.trace(cwd,filter,signal);
        calls.push([cwd,filter]);
        return {results:new Map(['one::first','one::first_more','two::second'].map(n=>['example::'+n,true]))};
    };
    await registerController({subscriptions:[]}, api, runSui, new Set());
    return {api,controller,calls,passed,failed,launches,messages,roots};
}

test('controller groups roots, runs once per package, respects selection, refreshes stale items', async t => {
    const {controller,calls,passed,roots} = await setup(t);
    const groups = [...controller.items.values()];
    assert.equal(groups.length,2);
    assert.equal(groups[0].label,'example');
    const [one,two] = groups[0].children.values();
    const [first,more] = one.children.values();
    assert.equal(first.range.start.line,9);
    assert.equal(first.uri.fsPath,path.join(roots[0],'tests/test.move'));
    await controller.execute({},token);
    assert.deepEqual(calls.splice(0),roots.map(root=>[root,undefined]));
    assert.equal(passed.splice(0).length,6);
    await controller.execute({include:[groups[0],one],exclude:[more,two]},token);
    assert.deepEqual(calls.splice(0),[[roots[0],'example::one::first']]);
    assert.deepEqual(passed.splice(0),['first']);
    await controller.execute({include:[one]},token);
    assert.deepEqual(calls,[[roots[0],'example::one::']]);
    fs.unlinkSync(first.uri.fsPath);
    await controller.refreshHandler();
    assert.deepEqual([...controller.items.keys()],[groups[1].id]);
});

test('debug targets one fresh trace and preserves passing and failing results', async t => {
    const {api,controller,roots,passed,failed,launches,messages} = await setup(t);
    const [pkg] = controller.items.values();
    const [mod] = pkg.children.values();
    const [first,more] = mod.children.values();
    const name = 'example::one::first';
    const debug = () => controller.debug({include:[first]},token);
    const trace = path.join(roots[0],'traces','example__one__first.json.zst');
    fs.mkdirSync(path.dirname(trace));
    const report = {results:new Map([[name,false],[name+'_more',true]]),details:new Map()};
    controller.trace = (cwd,filter) => {
        assert.equal(cwd,roots[0]);
        assert.equal(filter,name);
        fs.writeFileSync(trace,'trace');
        return report;
    };
    await debug();
    assert.deepEqual(failed,['first']);
    assert.deepEqual(launches,[[roots[0],{
        type:'move-debug',request:'launch',name:'Debug '+name,
        source:first.uri.fsPath,traceInfo:name,stopOnEntry:true
    }]]);
    report.results.set(name,true);
    controller.trace = () => report;
    await debug();
    fs.unlinkSync(trace);
    await debug();
    assert.equal(messages.filter(m=>m.includes('No fresh trace')).length,2);
    controller.trace = () => { fs.writeFileSync(trace,'new'); return report; };
    await debug();
    assert.equal(launches.length,2);
    assert.deepEqual(passed,['first','first','first']);
    await controller.debug({include:[first,more]},token);
    await controller.debug({include:[mod]},token);
    api.extensions.getExtension = () => undefined;
    await debug();
    assert.match(messages.at(-1),/mysten.move-trace-debug/);
    assert.equal(launches.length,2);
});
