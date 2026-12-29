const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

class Items extends Map {
    constructor(parent) { super(); this.parent = parent; }
    add(item) { item.parent = this.parent; this.set(item.id,item); }
    replace(items) { this.clear(); items.forEach(item => this.add(item)); }
}
const file = fsPath => ({scheme:'file', fsPath, path:fsPath, toString:()=> 'file://' + fsPath});
const subscribe = () => ({dispose(){}});
const token = {onCancellationRequested:subscribe};

test('controller groups roots, runs once per package, respects selection, refreshes stale items', async t => {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'controller-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    const roots = ['a','b'].map(name => path.join(dir,name));
    for (const root of roots) {
        fs.mkdirSync(path.join(root,'tests'),{recursive:true});
        fs.writeFileSync(path.join(root,'Move.toml'),'[package]\nname = "example"');
        fs.copyFileSync(path.join(__dirname,'fixtures/example.move'),path.join(root,'tests/test.move'));
    }
    const calls = [], passed = [];
    const controller = {
        items:new Items(),
        createTestItem(id,label,uri) {
            const item = {id,label,uri};
            item.children = new Items(item);
            return item;
        },
        createRunProfile(_,kind,fn) { this.execute = fn; },
        createTestRun:()=>({ token, started(){}, enqueued(){}, end(){}, appendOutput(){},
            passed:item=>passed.push(item.label), errored:assert.fail, failed:assert.fail })
    };
    const api = {
        tests:{createTestController:()=>controller}, TestRunProfileKind:{Run:1},
        Uri:{file,joinPath:(base,p)=>file(path.join(base.fsPath,p))},
        Range:class {constructor(start,end){this.start=start;this.end=end;}},
        Position:class {constructor(line,character){this.line=line;this.character=character;}},
        commands:{registerCommand:subscribe},
        workspace:{
            isTrusted:true, asRelativePath:uri=>uri.fsPath,
            createFileSystemWatcher:()=>({onDidCreate:subscribe,onDidChange:subscribe,onDidDelete:subscribe}),
            onDidChangeWorkspaceFolders:subscribe,
            findFiles:async()=>roots.map(root=>file(path.join(root,'Move.toml'))),
            getConfiguration:()=>({get:()=> 'sui'})
        }
    };
    const original = Module._load;
    Module._load = function(name,...args) {
        return name === 'vscode' ? api : original.call(this,name,...args);
    };
    let extension;
    try { extension = require('../out/extension'); } finally { Module._load = original; }
    t.mock.method(require('../out/runner'),'runSui',async (_,cwd,filter) => {
        calls.push([cwd,filter]);
        return {results:new Map(['one::first','one::first_more','two::second'].map(n=>['example::'+n,true]))};
    });
    await extension.activate({subscriptions:[]});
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
