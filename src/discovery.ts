import { readFile, readdir } from 'node:fs/promises';
import * as path from 'node:path';

export interface Found {
    module: string;
    name: string;
    start: number;
    end: number;
}

// Keep UTF-16 offsets intact for TextDocument positions, including CRLF input.
function lex(source: string) {
    const tokens: { value: string; offset: number }[] = [];
    const pattern = /\/\/[^\n]*|\/\*|"(?:\\[\s\S]|[^"\\])*(?:"|$)|`[^`]*`|[\w]+|::|\S/g;
    for (let match; (match = pattern.exec(source));) {
        const value = match[0];
        if (value.startsWith('//') || value.startsWith('"')) continue;
        if (value === '/*') {
            let depth = 1;
            const delimiters = /\/\*|\*\//g;
            delimiters.lastIndex = pattern.lastIndex;
            while (depth) {
                const next = delimiters.exec(source);
                if (!next) return tokens;
                depth += next[0] === '/*' ? 1 : -1;
            }
            pattern.lastIndex = delimiters.lastIndex;
        } else {
            tokens.push({ value, offset: match.index });
        }
    }
    return tokens;
}

export function discover(source: string): Found[] {
    const tokens = lex(source);
    const at = (i: number) => tokens[i]?.value ?? '';
    const id = (i: number) => at(i).replace(/^`|`$/g, '');
    const result: Found[] = [];
    let module = '', depth = 0, test = false;
    for (let i = 0; i < tokens.length; i++) {
        if (at(i) === 'module' && at(i + 2) === '::' && [';', '{'].includes(at(i + 4))) {
            module = id(i + 1) + '::' + id(i + 3);
            i += 4;
            depth = 0;
            test = false;
            continue;
        }
        if (!module) continue;
        if (at(i) === '{') { depth++; test = false; continue; }
        if (at(i) === '}') {
            if (!depth) module = '';
            else depth--;
            continue;
        }
        if (depth) continue;
        if (at(i) === '#' && at(i + 1) === '[') {
            let nesting = 1;
            i += 2;
            for (; i < tokens.length && nesting; i++) {
                const v = at(i);
                if (nesting === 1 && ['[', ','].includes(at(i - 1)) &&
                    ['test', 'random_test'].includes(v)) test = true;
                if (['(', '[', '{'].includes(v)) nesting++;
                if ([')', ']', '}'].includes(v)) nesting--;
            }
            i--;
            continue;
        }
        if (test && at(i) === 'fun' && /^(`\w+`|\w+)$/.test(at(i + 1))) {
            const start = tokens[i + 1].offset;
            result.push({ module, name: id(i + 1), start, end: start + at(i + 1).length });
            test = false;
        }
        if (at(i) === ';') test = false;
    }
    return result;
}

export const ignored = new Set(['build', 'node_modules', '.git']);
export async function scanPackage(directory: string) {
    const files: { file: string; source: string; tests: Found[] }[] = [];
    async function visit(folder: string) {
        const entries = await readdir(folder, { withFileTypes: true }).catch(error => {
            if (error.code === 'ENOENT') return [];
            throw error;
        });
        if (entries.some(e => e.name === 'Move.toml')) return;
        for (const e of entries) {
            const file = path.join(folder, e.name);
            if (e.isDirectory() && !ignored.has(e.name)) await visit(file);
            if (e.isFile() && e.name.endsWith('.move')) {
                const source = await readFile(file, 'utf8');
                const tests = discover(source);
                if (tests.length) files.push({ file, source, tests });
            }
        }
    }
    for (const name of ['sources', 'tests']) await visit(path.join(directory, name));
    return files;
}
