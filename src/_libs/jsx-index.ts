import type * as vscode from 'vscode';
import type * as ts from 'typescript';
import { DocumentIndexCache } from './document-cache';

export interface ModuleImport {
    readonly identifier: string;
    readonly specifier: string;
}

export interface StyleReference {
    readonly start: number;
    readonly end: number;
    readonly nameStart: number;
    readonly nameEnd: number;
    readonly module: number;
    readonly name: string;
}

interface JsxSpan {
    start: number;
    end: number;
    parent: number;
    references: number[];
}

export interface JsxIndex {
    readonly imports: readonly ModuleImport[];
    readonly elements: readonly JsxSpan[];
    readonly references: readonly StyleReference[];
    readonly byModule: readonly ReadonlyMap<string, readonly StyleReference[]>[];
}

interface Scope {
    parent?: Scope;
    functionScope: boolean;
    bindings: Map<string, number | undefined>;
}

let compiler: typeof ts | undefined;
export const jsxIndexCache = new DocumentIndexCache<JsxIndex>();

export function getJsxIndex(document: vscode.TextDocument): JsxIndex {
    return jsxIndexCache.get(document, () => {
        // No compiler or AST is loaded until JSX analysis is actually needed.
        const api: typeof ts = compiler ??= require('typescript');
        return buildIndex(api, document);
    });
}

function buildIndex(api: typeof ts, document: vscode.TextDocument): { value: JsxIndex; records: number } {
    const source = api.createSourceFile(document.fileName, document.getText(), api.ScriptTarget.Latest, false,
        document.languageId === 'javascriptreact' ? api.ScriptKind.JSX : api.ScriptKind.TSX);
    const strings = new Map<string, string>();
    function intern(value: string): string {
        let copy = strings.get(value);
        if (copy == null) {
            // Detach long substring-backed names from the source text before caching them.
            copy = Buffer.from(value, 'utf16le').toString('utf16le');
            strings.set(copy, copy);
        }
        return copy;
    }
    const imports: ModuleImport[] = [];
    const root: Scope = { functionScope: true, bindings: new Map() };
    for (const statement of source.statements) {
        if (!api.isImportDeclaration(statement) || !api.isStringLiteral(statement.moduleSpecifier)) continue;
        const clause = statement.importClause;
        if (clause?.name && !clause.isTypeOnly && /\.module\.(css|scss)$/.test(statement.moduleSpecifier.text)) {
            root.bindings.set(clause.name.text, imports.length);
            imports.push({ identifier: intern(clause.name.text), specifier: intern(statement.moduleSpecifier.text) });
        }
    }
    const elements: JsxSpan[] = [];
    if (imports.length === 0) {
        return { value: { imports, elements, references: [], byModule: [] }, records: 0 };
    }
    const importNames = new Set(imports.map(entry => entry.identifier));
    const pending: Array<Omit<StyleReference, 'module'> & { scope: Scope; identifier: string; owner: number }> = [];

    function bind(name: ts.BindingName, scope: Scope): void {
        if (api.isIdentifier(name)) scope.bindings.set(name.text, undefined);
        else for (const element of name.elements) if (api.isBindingElement(element)) bind(element.name, scope);
    }

    function visit(node: ts.Node, scope: Scope, parent: ts.Node | undefined, element: number, owner: number): void {
        if (api.isFunctionDeclaration(node) && node.name) bind(node.name, scope);
        if (api.isClassDeclaration(node) && node.name) bind(node.name, scope);
        if (api.isFunctionLike(node)) {
            scope = { parent: scope, functionScope: true, bindings: new Map() };
            for (const parameter of node.parameters) bind(parameter.name, scope);
            if (api.isFunctionExpression(node) && node.name) bind(node.name, scope);
        } else if (api.isBlock(node) || api.isCatchClause(node) || api.isCaseBlock(node) ||
            api.isForStatement(node) || api.isForOfStatement(node) || api.isForInStatement(node) ||
            api.isClassExpression(node)) {
            scope = { parent: scope, functionScope: false, bindings: new Map() };
            if (api.isClassExpression(node) && node.name) bind(node.name, scope);
        }
        if (api.isVariableDeclaration(node)) {
            let bindingScope = scope;
            if (parent && api.isVariableDeclarationList(parent) && !(parent.flags & api.NodeFlags.BlockScoped)) {
                while (!bindingScope.functionScope && bindingScope.parent) bindingScope = bindingScope.parent;
            }
            bind(node.name, bindingScope);
        }
        if (api.isJsxElement(node) || api.isJsxSelfClosingElement(node)) {
            const index = elements.length;
            elements.push({ start: node.getStart(source), end: node.end, parent: element, references: [] });
            element = index;
            owner = -1;
        }
        if (api.isJsxAttribute(node)) {
            owner = api.isIdentifier(node.name) && node.name.text === 'className' ? element : -1;
        }
        let expression: ts.Expression | undefined;
        let name: string | undefined;
        let nameStart = 0;
        let nameEnd = 0;
        if (api.isPropertyAccessExpression(node) && api.isIdentifier(node.name)) {
            expression = node.expression;
            name = node.name.text;
            nameStart = node.name.getStart(source);
            nameEnd = node.name.end;
        } else if (api.isElementAccessExpression(node) &&
            (api.isStringLiteral(node.argumentExpression) || api.isNoSubstitutionTemplateLiteral(node.argumentExpression))) {
            expression = node.expression;
            name = node.argumentExpression.text;
            nameStart = node.argumentExpression.getStart(source) + 1;
            nameEnd = node.argumentExpression.end - 1;
        }
        if (expression && api.isIdentifier(expression) && importNames.has(expression.text) && name != null) {
            pending.push({
                start: node.getStart(source), end: node.end, nameStart, nameEnd,
                name: intern(name), identifier: expression.text, scope, owner,
            });
        }
        api.forEachChild(node, child => visit(child, scope, node, element, owner));
    }
    visit(source, root, undefined, -1, -1);

    const references: StyleReference[] = [];
    const byModule = imports.map(() => new Map<string, StyleReference[]>());
    for (const ref of pending) {
        let scope: Scope | undefined = ref.scope;
        while (scope && !scope.bindings.has(ref.identifier)) scope = scope.parent;
        const module = scope?.bindings.get(ref.identifier);
        if (module == null) continue;
        const reference: StyleReference = {
            start: ref.start, end: ref.end, nameStart: ref.nameStart, nameEnd: ref.nameEnd, module, name: ref.name,
        };
        const id = references.length;
        references.push(reference);
        const bucket = byModule[module].get(ref.name);
        if (bucket) bucket.push(reference);
        else byModule[module].set(ref.name, [reference]);
        if (ref.owner >= 0) elements[ref.owner].references.push(id);
    }
    // AST nodes and lexical scopes stay local to this call; cached values contain only offsets and names.
    return {
        value: { imports, elements, references, byModule },
        records: imports.length + elements.length + references.length * 2
            + elements.reduce((count, span) => count + span.references.length, 0),
    };
}

export function currentClasses(index: JsxIndex, offset: number): Map<number, string[]> {
    let lo = 0;
    let hi = index.elements.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (index.elements[mid].start <= offset) lo = mid + 1;
        else hi = mid;
    }
    let element = lo - 1;
    while (element >= 0 && offset >= index.elements[element].end) element = index.elements[element].parent;
    const result = new Map<number, string[]>();
    if (element < 0) return result;
    for (const id of index.elements[element].references) {
        const ref = index.references[id];
        const names = result.get(ref.module);
        if (names == null) result.set(ref.module, [ref.name]);
        else if (!names.includes(ref.name)) names.push(ref.name);
    }
    return result;
}

export function referenceAt(index: JsxIndex, offset: number): StyleReference | undefined {
    let lo = 0;
    let hi = index.references.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (index.references[mid].nameStart <= offset) lo = mid + 1;
        else hi = mid;
    }
    const reference = index.references[lo - 1];
    return reference && offset <= reference.nameEnd ? reference : undefined;
}
