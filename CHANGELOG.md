# Changelog

## [0.2.2] - 2026-12-23

### Changed
- Moved to the `juncha9` publisher under a new extension ID, `juncha9.css-classcope-v2`. The previous extension, `alkemic-studio.css-classcope`, no longer receives updates, so install this one and uninstall the old one.

## [0.2.1] - 2026-12-23

### Changed
- The license names juncha9 as the sole copyright holder. The MIT terms are unchanged.

## [0.2.0] - 2026-10-24

### Changed
- Replace retained ASTs with document-version indexes of imports, JSX spans, class references and CSS rule offsets. Load TypeScript only when JSX analysis is needed.
- Bound each index cache by document count and structural records, retaining one oversized index alone for reuse. Release entries when documents change, close, or become hidden.
- Check for visible counterpart document types before analyzing highlights, avoiding filesystem lookups and unnecessary parsing.
- Reuse unchanged highlight results across split views, preserving all overview-ruler matches, and update only affected editor decorations.
- Resolve actual relative CSS Module imports, including multiple imports and stylesheets in other directories.
- Share document opens and CSS indexes between Hover and Go to Definition.

### Added
- Static string bracket references such as `styles['with-dash']`.
- Regression tests and a repeatable parser / retained-heap benchmark.

### Fixed
- Prevent stale index reuse when a file is reopened at the same document version.
- Refresh highlights after text or visible-editor changes and cancel pending selection updates on editor switches.
- Ignore commented imports, string contents, unrelated identifiers and locally shadowed CSS Module names.
- Respect comments and quoted braces in CSS rule extraction, and avoid duplicate hover blocks for repeated class selectors in one rule.
- Ignore cancelled or outdated asynchronous provider results and handle missing imported stylesheets.

## [0.1.1] - 2026-04-27

### Changed
- Updated extension icon
- Reorganized source layout
- Updated README and documentation images

## [0.1.0] - 2026-04-26

### Added
- Initial release
- **TSX / JSX → CSS Module** highlight: when the cursor is on a `styles.foo` reference in a `.tsx` or `.jsx` file, the matching `.foo` declaration in the sibling `*.module.css` / `*.module.scss` file is highlighted
- **CSS Module → TSX / JSX** highlight: when the cursor is on a `.foo` class declaration in a CSS Module file, all `styles.foo` references in the sibling `.tsx` / `.jsx` file are highlighted (`.tsx` is preferred when both siblings exist)
- **Hover preview**: hovering a `styles.foo` reference in a `.tsx` / `.jsx` file shows the matching CSS rule body as a popup (works even when the CSS file is not open)
- **Go to Definition**: `Ctrl+Click` (or `F12`) on a `styles.foo` reference jumps to the matching `.foo` declaration in the CSS Module file
- Configurable highlight color via `cssClasscope.highlightColor` (background, outline, and overview-ruler marker share the same color)
- Overview ruler markers so matches are visible even when scrolled out of view
- Support for both `.module.css` and `.module.scss` companion files
- TypeScript AST-based JSX parsing with per-document caching for low-overhead cursor tracking
- Selection-event debouncing (120ms) to avoid redundant work during rapid cursor movement
