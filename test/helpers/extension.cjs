const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.resolve(__dirname, '../..');

class Position {
    constructor(line, character) { this.line = line; this.character = character; }
}

class Range {
    constructor(start, end) { this.start = start; this.end = end; }
    isEqual(other) {
        return this.start.line === other.start.line && this.start.character === other.start.character &&
            this.end.line === other.end.line && this.end.character === other.end.character;
    }
}

class Uri {
    constructor(file) { this.fsPath = path.resolve(file); this.scheme = 'file'; this.authority = ''; }
    get path() { return this.fsPath.replace(/\\/g, '/'); }
    toString() { return `${this.scheme}://${this.authority}${this.fsPath}`; }
    static file(file) { return new Uri(file); }
    static joinPath(base, ...segments) {
        const uri = new Uri(path.resolve(base.fsPath, ...segments));
        uri.scheme = base.scheme;
        uri.authority = base.authority;
        return uri;
    }
}

function createDocument(text, filename = 'Button.tsx', languageId = 'typescriptreact') {
    let starts;
    const document = {
        uri: Uri.file(filename), fileName: path.resolve(filename), languageId,
        version: 1, isClosed: false, reads: 0,
        get text() { return text; },
        setText(value) {
            text = value;
            starts = [0];
            for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
            this.version++;
        },
        getText(range) {
            if (range) return text.slice(this.offsetAt(range.start), this.offsetAt(range.end));
            this.reads++;
            return text;
        },
        offsetAt(position) { return starts[position.line] + position.character; },
        positionAt(offset) {
            let low = 0, high = starts.length;
            while (low + 1 < high) {
                const mid = (low + high) >>> 1;
                if (starts[mid] <= offset) low = mid;
                else high = mid;
            }
            return new Position(low, offset - starts[low]);
        },
        getWordRangeAtPosition(position, pattern) {
            const lineStart = starts[position.line];
            const line = text.slice(lineStart, starts[position.line + 1] ?? text.length);
            const words = new RegExp(pattern.source, 'g');
            for (let match; (match = words.exec(line));) {
                if (match.index <= position.character && position.character <= match.index + match[0].length) {
                    return new Range(new Position(position.line, match.index), new Position(position.line, match.index + match[0].length));
                }
            }
        },
    };
    document.setText(text);
    document.version = 1;
    return document;
}

function createEditor(document, needle = 'styles.one') {
    const editor = {
        document, calls: [], selection: {active: new Position(0, 0)},
        setDecorations(decoration, ranges) { this.calls.push({decoration, ranges}); },
        moveTo(value, extra = 0) {
            const offset = document.text.indexOf(value);
            if (offset < 0) throw new Error(`Missing cursor target: ${value}`);
            this.selection.active = document.positionAt(offset + extra);
        },
    };
    if (needle != null) editor.moveTo(needle);
    return editor;
}

function emitter() {
    const listeners = new Set();
    return {
        event(listener) { listeners.add(listener); return {dispose: () => listeners.delete(listener)}; },
        fire(value) { for (const listener of listeners) listener(value); },
    };
}

function createHarness({sourceRoot = root} = {}) {
    const counters = {parses: 0, stats: 0, opens: 0};
    const events = Object.fromEntries(['selection', 'active', 'visible', 'close', 'open', 'change', 'config'].map(name => [name, emitter()]));
    const providers = {};
    const disk = new Map();
    const timers = new Map();
    let nextTimer = 0;
    let compilerLoads = 0;
    const vscode = {
        Position, Range, Uri,
        TabInputText: class { constructor(uri) { this.uri = uri; } },
        OverviewRulerLane: {Right: 4},
        MarkdownString: class {
            value = '';
            appendMarkdown(value) { this.value += value; }
            appendCodeblock(value, language) { this.value += `\n${language}\n${value}\n`; }
        },
        Hover: class { constructor(contents, range) { this.contents = contents; this.range = range; } },
        Location: class { constructor(uri, range) { this.uri = uri; this.range = range; } },
        window: {
            visibleTextEditors: [], activeTextEditor: undefined, tabGroups: {all: []},
            onDidChangeTextEditorSelection: events.selection.event,
            onDidChangeActiveTextEditor: events.active.event,
            onDidChangeVisibleTextEditors: events.visible.event,
            createTextEditorDecorationType: () => ({disposed: false, dispose() { this.disposed = true; }}),
        },
        workspace: {
            textDocuments: [],
            getConfiguration: () => ({get: (_key, fallback) => fallback}),
            onDidChangeConfiguration: events.config.event,
            onDidCloseTextDocument: events.close.event,
            onDidOpenTextDocument: events.open.event,
            onDidChangeTextDocument: events.change.event,
            fs: {stat: async uri => {
                counters.stats++;
                if (!disk.has(uri.toString())) throw new Error('File not found');
                return {};
            }},
            openTextDocument: async uri => {
                counters.opens++;
                const document = disk.get(uri.toString());
                if (!document) throw new Error('File not found');
                if (!vscode.workspace.textDocuments.includes(document)) vscode.workspace.textDocuments.push(document);
                return document;
            },
        },
        languages: {
            registerHoverProvider: (_selector, provider) => { providers.hover = provider; return {dispose() {}}; },
            registerDefinitionProvider: (_selector, provider) => { providers.definition = provider; return {dispose() {}}; },
        },
    };
    // Count parsing without a Proxy trap on every compiler predicate during AST traversal.
    const countedTs = { ...ts,
        createSourceFile: (...args) => { counters.parses++; return ts.createSourceFile(...args); },
    };
    const modules = new Map();
    function load(filename) {
        filename = path.resolve(filename);
        if (modules.has(filename)) return modules.get(filename).exports;
        const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
            compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true},
        }).outputText;
        const mod = {exports: {}};
        modules.set(filename, mod);
        const localRequire = name => {
            if (name === 'vscode') return vscode;
            if (name === 'typescript') { compilerLoads++; return countedTs; }
            if (name.startsWith('.')) {
                const candidate = path.resolve(path.dirname(filename), name);
                return load(fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()
                    ? path.join(candidate, 'index.ts') : `${candidate}.ts`);
            }
            return require(name);
        };
        // Keep the module cache, VS Code API, and debounce clock isolated per test.
        new Function('require', 'module', 'exports', 'setTimeout', 'clearTimeout', code)(
            localRequire, mod, mod.exports,
            callback => { timers.set(++nextTimer, callback); return nextTimer; },
            timer => timers.delete(timer),
        );
        return mod.exports;
    }
    const extension = load(path.join(sourceRoot, 'src/extension.ts'));
    const lib = load(path.join(sourceRoot, 'src/_libs/index.ts'));
    const defs = load(path.join(sourceRoot, 'src/_defs/index.ts'));
    const context = {subscriptions: []};
    return {
        counters, events, vscode, extension, lib, defs, providers, disk,
        load: relative => load(path.resolve(sourceRoot, relative)),
        get compilerLoads() { return compilerLoads; },
        get pendingTimers() { return timers.size; },
        activate(editors, active = editors[0]) {
            vscode.window.visibleTextEditors = editors;
            vscode.window.activeTextEditor = active;
            vscode.workspace.textDocuments = [...new Set(editors.map(editor => editor.document))];
            extension.activate(context);
        },
        select(editor) { events.selection.fire({textEditor: editor}); },
        flush() { const callbacks = [...timers.values()]; timers.clear(); for (const callback of callbacks) callback(); },
        dispose() { extension.deactivate(); for (const subscription of context.subscriptions) subscription.dispose(); },
    };
}

module.exports = {createHarness, createDocument, createEditor};
