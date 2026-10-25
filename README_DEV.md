# CSS Classcope — Development Notes

Contributor notes. For usage, see [README.md](./README.md).

## Commands

```sh
npm install
npm run typecheck   # tsc --noEmit
npm run test:unit   # node --test test/*.test.cjs
npm run build       # tsup → dist/extension.js (vscode, typescript external)
npm run benchmark
```

Press `F5` (`debug` launch config) to launch an Extension Development Host; it runs `npm: build` first.

## Layout

- `src/extension.ts` — activation, highlight decoration, Hover and Go to Definition providers
- `src/_libs/jsx-index.ts` — JSX index (imports, element spans, class references)
- `src/_libs/css-index.ts` — CSS / SCSS index (selector and rule offsets)
- `src/_libs/document-cache.ts` — bounded per-document index cache
- `src/_defs/index.ts` — constants (debounce, cache limits, colors, languages)
- `test/` — unit tests and benchmark run against a mock VS Code API (`test/helpers`)

## Design notes

- The TypeScript compiler loads when JSX analysis is first needed. A temporary AST produces an index of imports, JSX element boundaries and class references; the AST and source text are not retained. Cursor lookups reuse the index until the document changes or its entry is evicted.
- The separate JSX and CSS caches each retain at most four documents with a budget of 100,000 structural records. One index exceeding that budget is kept alone to allow reuse of a large document. This is a soft record budget, not a byte or heap-memory cap. Entries are invalidated on edits and close; visibility changes remove hidden entries. Hover can also populate the bounded cache for a stylesheet that is not visible.
- Highlighting checks for visible documents of the counterpart type before analysis, without filesystem lookups. Unchanged ranges are reused across split views, including all off-screen matches for overview-ruler markers.
- Hover and Go to Definition reuse open documents and share pending file opens.
- `typescript` is a runtime dependency kept external to the bundle, so `vsce` ships it from `node_modules`.

## Benchmark

The benchmark uses the real TypeScript parser and a mock VS Code API, with separate processes for 12,000- and 14,000-element documents. It reports initial analysis time, retained heap after GC, and cursor updates with unchanged highlights. It excludes cold compiler loading, the debounce delay, extension-host IPC and editor rendering; it is not an end-to-end UI benchmark. Initial indexing does more work than parsing alone, in exchange for smaller retained data and faster subsequent cursor updates.

To compare against an earlier source snapshot, run `npm run benchmark -- --baseline /path/to/snapshot`. The snapshot must contain the earlier `src/` directory and expose `getCurrentClassNames` for this harness.

## Release

1. Move `[Unreleased]` in [CHANGELOG.md](./CHANGELOG.md) to `[x.y.z] - YYYY-MM-DD`.
2. Bump `version` in `package.json` in a dedicated commit (`판 x.y.z`).
3. `npm run typecheck && npm run test:unit && npm run build`
4. `npm run package` → `css-classcope-x.y.z.vsix`; install it locally to smoke-test.
5. `npm run publish`
