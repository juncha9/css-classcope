import * as vscode from 'vscode';
import {
    SELECTION_DEBOUNCE_MS, DEFAULT_HIGHLIGHT_COLOR, OUTLINE_ALPHA, BACKGROUND_ALPHA,
    SUPPORTED_LANGUAGES, JSX_LANGUAGES,
} from './_defs';
import { SourceLanguage } from './_types';
import {
    withAlpha, getJsxIndex, currentClasses, referenceAt, moduleUri, visibleDocuments, isCssModule,
    findClassRanges, getClassNameAtPosition, findStyleRefsInTsx, extractRuleBlocks,
    invalidateDocumentIndexes, retainDocumentIndexes, clearDocumentIndexes,
} from './_libs';

interface HighlightTarget {
    tsxDocument: vscode.TextDocument;
    cssDocument: vscode.TextDocument;
    identifier: string;
    classNames: string[];
}
interface HighlightSnapshot {
    targets: Array<HighlightTarget & { tsxVersion: number; cssVersion: number }>;
    ranges: Map<vscode.TextDocument, vscode.Range[]>;
}

let highlightDecoration: vscode.TextEditorDecorationType | undefined;
let selectionDebounceTimer: NodeJS.Timeout | undefined;
let lastHighlight: HighlightSnapshot | undefined;
let active = false;
const inFlightDocuments = new Map<string, Promise<vscode.TextDocument | undefined>>();
const appliedHighlights = new Map<vscode.TextEditor, {
    document: vscode.TextDocument; version: number; ranges: vscode.Range[];
}>();

function initDecoration(): void {
    disposeDecoration();
    const color = vscode.workspace.getConfiguration('cssClasscope')
        .get<string>('highlightColor', DEFAULT_HIGHLIGHT_COLOR);
    const strongColor = withAlpha(color, OUTLINE_ALPHA);
    highlightDecoration = vscode.window.createTextEditorDecorationType({
        backgroundColor: withAlpha(color, BACKGROUND_ALPHA),
        outline: '1px solid ' + strongColor,
        borderRadius: '2px',
        overviewRulerColor: strongColor,
        overviewRulerLane: vscode.OverviewRulerLane.Right,
    });
}

function disposeDecoration(): void {
    highlightDecoration?.dispose();
    highlightDecoration = undefined;
    appliedHighlights.clear();
    lastHighlight = undefined;
}

function clearAllHighlights(): void {
    for (const editor of appliedHighlights.keys()) setHighlightRanges(editor, []);
    lastHighlight = undefined;
}

function cancelPendingHighlight(): void {
    if (selectionDebounceTimer != null) clearTimeout(selectionDebounceTimer);
    selectionDebounceTimer = undefined;
}

function scheduleHighlight(): void {
    if (!active) return;
    cancelPendingHighlight();
    selectionDebounceTimer = setTimeout(() => {
        selectionDebounceTimer = undefined;
        updateHighlight(vscode.window.activeTextEditor);
    }, SELECTION_DEBOUNCE_MS);
}

export function activate(context: vscode.ExtensionContext): void {
    active = true;
    initDecoration();
    context.subscriptions.push(
        vscode.window.onDidChangeTextEditorSelection(event => {
            if (event.textEditor === vscode.window.activeTextEditor) scheduleHighlight();
        }),
        vscode.window.onDidChangeActiveTextEditor(editor => {
            cancelPendingHighlight();
            updateHighlight(editor);
        }),
        vscode.window.onDidChangeVisibleTextEditors(editors => {
            cancelPendingHighlight();
            retainDocumentIndexes(editors.map(editor => editor.document));
            updateHighlight(vscode.window.activeTextEditor);
        }),
        vscode.workspace.onDidCloseTextDocument(document => {
            invalidateDocumentIndexes(document);
            cancelPendingHighlight();
            updateHighlight(vscode.window.activeTextEditor);
        }),
        // Language changes can close/reopen the document without changing the visible editor set.
        vscode.workspace.onDidOpenTextDocument(document => {
            if (vscode.window.visibleTextEditors.some(editor => editor.document === document)) {
                updateHighlight(vscode.window.activeTextEditor);
            }
        }),
        vscode.workspace.onDidChangeTextDocument(event => {
            if (event.contentChanges.length === 0) return;
            invalidateDocumentIndexes(event.document);
            if (vscode.window.visibleTextEditors.some(editor => editor.document === event.document)) scheduleHighlight();
        }),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (!event.affectsConfiguration('cssClasscope.highlightColor')) return;
            cancelPendingHighlight();
            initDecoration();
            updateHighlight(vscode.window.activeTextEditor);
        }),
        vscode.languages.registerHoverProvider([...JSX_LANGUAGES], { provideHover: provideStyleHover }),
        vscode.languages.registerDefinitionProvider([...JSX_LANGUAGES], { provideDefinition: provideStyleDefinition }),
    );
    updateHighlight(vscode.window.activeTextEditor);
}

function resolveStyleRefAtPosition(document: vscode.TextDocument, position: vscode.Position) {
    if (document.isClosed) return undefined;
    const index = getJsxIndex(document);
    const reference = referenceAt(index, document.offsetAt(position));
    if (reference == null) return undefined;
    const uri = moduleUri(document, index.imports[reference.module]);
    if (uri == null) return undefined;
    return {
        uri, word: reference.name, version: document.version,
        range: new vscode.Range(document.positionAt(reference.nameStart), document.positionAt(reference.nameEnd)),
    };
}

function openCssDocument(uri: vscode.Uri): Promise<vscode.TextDocument | undefined> {
    const key = uri.toString();
    const existing = vscode.workspace.textDocuments.find(document => !document.isClosed && document.uri.toString() === key)
        ?? visibleDocuments().find(document => document.uri.toString() === key);
    if (existing) return Promise.resolve(existing);
    const pending = inFlightDocuments.get(key);
    if (pending) return pending;
    const opening = Promise.resolve(vscode.workspace.openTextDocument(uri))
        .catch(() => undefined).finally(() => {
            if (inFlightDocuments.get(key) === opening) inFlightDocuments.delete(key);
        });
    inFlightDocuments.set(key, opening);
    return opening;
}

async function provideStyleHover(
    document: vscode.TextDocument, position: vscode.Position, token?: vscode.CancellationToken
): Promise<vscode.Hover | undefined> {
    if (!active || token?.isCancellationRequested) return undefined;
    const ref = resolveStyleRefAtPosition(document, position);
    if (!ref) return undefined;
    const css = await openCssDocument(ref.uri);
    if (!active || token?.isCancellationRequested || document.isClosed ||
        document.version !== ref.version || !css || css.isClosed) return undefined;
    const blocks = extractRuleBlocks(css, ref.word);
    if (blocks.length === 0) return undefined;
    const markdown = new vscode.MarkdownString();
    markdown.isTrusted = false;
    blocks.forEach((block, index) => {
        if (index > 0) markdown.appendMarkdown('\n\n---\n\n');
        markdown.appendCodeblock(block, css.languageId === 'scss' ? 'scss' : 'css');
    });
    return new vscode.Hover(markdown, ref.range);
}

async function provideStyleDefinition(
    document: vscode.TextDocument, position: vscode.Position, token?: vscode.CancellationToken
): Promise<vscode.Definition | undefined> {
    if (!active || token?.isCancellationRequested) return undefined;
    const ref = resolveStyleRefAtPosition(document, position);
    if (!ref) return undefined;
    const css = await openCssDocument(ref.uri);
    if (!active || token?.isCancellationRequested || document.isClosed ||
        document.version !== ref.version || !css || css.isClosed) return undefined;
    const ranges = findClassRanges(css, ref.word);
    return ranges.length > 0 ? ranges.map(range => new vscode.Location(css.uri, range)) : undefined;
}

function updateHighlight(editor: vscode.TextEditor | undefined): void {
    if (!active) return;
    if (!highlightDecoration || !editor || editor.document.isClosed ||
        !vscode.window.visibleTextEditors.includes(editor) ||
        !SUPPORTED_LANGUAGES.has(editor.document.languageId as SourceLanguage)) {
        clearAllHighlights();
        return;
    }
    const targets = JSX_LANGUAGES.has(editor.document.languageId as SourceLanguage)
        ? targetsFromTsx(editor) : targetsFromCss(editor);
    if (targets.length === 0) clearAllHighlights();
    else applyHighlight(targets);
}

function targetsFromTsx(editor: vscode.TextEditor): HighlightTarget[] {
    const styles = visibleDocuments().filter(isCssModule);
    if (styles.length === 0) return [];
    const document = editor.document;
    const index = getJsxIndex(document);
    const targets: HighlightTarget[] = [];
    for (const [module, classNames] of currentClasses(index, document.offsetAt(editor.selection.active))) {
        const imported = index.imports[module];
        const uri = moduleUri(document, imported);
        const css = uri && styles.find(style => style.uri.toString() === uri.toString());
        if (css) targets.push({ tsxDocument: document, cssDocument: css, identifier: imported.identifier, classNames });
    }
    return targets;
}

function targetsFromCss(editor: vscode.TextEditor): HighlightTarget[] {
    const css = editor.document;
    if (!isCssModule(css)) return [];
    const sources = visibleDocuments().filter(document => JSX_LANGUAGES.has(document.languageId as SourceLanguage));
    if (sources.length === 0) return [];
    const className = getClassNameAtPosition(css, editor.selection.active);
    if (!className) return [];
    // Keep the existing TSX-over-JSX preference; all split views of the chosen document are updated.
    sources.sort((a, b) => Number(b.languageId === 'typescriptreact') - Number(a.languageId === 'typescriptreact'));
    for (const source of sources) {
        const targets: HighlightTarget[] = [];
        for (const imported of getJsxIndex(source).imports) {
            if (moduleUri(source, imported)?.toString() === css.uri.toString()) {
                targets.push({ tsxDocument: source, cssDocument: css, identifier: imported.identifier, classNames: [className] });
            }
        }
        if (targets.length > 0) return targets;
    }
    return [];
}

function applyHighlight(targets: HighlightTarget[]): void {
    const normalized = targets.map(target => ({
        ...target, classNames: [...new Set(target.classNames)].sort(),
        tsxVersion: target.tsxDocument.version, cssVersion: target.cssDocument.version,
    }));
    const previous = lastHighlight;
    const unchanged = previous != null && previous.targets.length === normalized.length &&
        normalized.every((target, index) => {
            const old = previous.targets[index];
            return target.tsxDocument === old.tsxDocument && target.cssDocument === old.cssDocument &&
                target.tsxVersion === old.tsxVersion && target.cssVersion === old.cssVersion &&
                target.identifier === old.identifier && target.classNames.length === old.classNames.length &&
                target.classNames.every((name, i) => name === old.classNames[i]);
        });
    let desired: Map<vscode.TextDocument, vscode.Range[]>;
    if (unchanged) desired = previous.ranges;
    else {
        desired = new Map();
        const append = (document: vscode.TextDocument, ranges: vscode.Range[]) => {
            const bucket = desired.get(document);
            if (bucket) for (const range of ranges) bucket.push(range);
            else desired.set(document, ranges);
        };
        for (const target of normalized) {
            append(target.cssDocument, target.classNames.flatMap(name => findClassRanges(target.cssDocument, name)));
            append(target.tsxDocument, findStyleRefsInTsx(target.tsxDocument, target.classNames, target.identifier));
        }
        for (const [document, ranges] of desired) {
            ranges.sort((a, b) => a.start.line - b.start.line || a.start.character - b.start.character
                || a.end.line - b.end.line || a.end.character - b.end.character);
            desired.set(document, ranges.filter((range, index) => index === 0 || !range.isEqual(ranges[index - 1])));
        }
        lastHighlight = { targets: normalized, ranges: desired };
    }
    for (const editor of appliedHighlights.keys()) {
        if (!desired.has(editor.document) || !vscode.window.visibleTextEditors.includes(editor)) setHighlightRanges(editor, []);
    }
    for (const editor of vscode.window.visibleTextEditors) {
        const ranges = desired.get(editor.document);
        if (ranges) setHighlightRanges(editor, ranges);
    }
}

function setHighlightRanges(editor: vscode.TextEditor, ranges: vscode.Range[]): void {
    const previous = appliedHighlights.get(editor);
    if (!highlightDecoration || editor.document.isClosed || !vscode.window.visibleTextEditors.includes(editor)) {
        appliedHighlights.delete(editor);
        return;
    }
    if (ranges.length === 0 && !previous) return;
    if (previous?.document === editor.document && previous.version === editor.document.version &&
        (previous.ranges === ranges || (previous.ranges.length === ranges.length &&
        ranges.every((range, index) => range.isEqual(previous.ranges[index]))))) return;
    editor.setDecorations(highlightDecoration, ranges);
    if (ranges.length === 0) appliedHighlights.delete(editor);
    else appliedHighlights.set(editor, { document: editor.document, version: editor.document.version, ranges });
}

export function deactivate(): void {
    active = false;
    cancelPendingHighlight();
    disposeDecoration();
    clearDocumentIndexes();
    inFlightDocuments.clear();
}
