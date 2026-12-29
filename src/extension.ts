import * as vscode from 'vscode';
import { registerController } from './controller';
import { disposeClientConfig, runSui } from './runner';

const active = new Set<AbortController>();

export function activate(context: vscode.ExtensionContext) {
    return registerController(context, vscode, runSui, active);
}

export function deactivate() {
    active.forEach(c => c.abort());
    return disposeClientConfig();
}
