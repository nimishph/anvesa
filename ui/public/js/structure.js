/**
 * ANVESA UI — Structure view: what the structural walk makes of a file, stage by stage.
 *
 * The same stages as the structural tour on the command line: the source, the syntax tree's kinds,
 * which kinds the mapping keeps, the W-expression outline, symbols, calls, imports and gaps, and
 * across the project, functions that share a shape. Files are parsed afresh by the server.
 */

import { showStatePanel, stateOf, unreachable } from './state-panel.js';

const STAGES = [
  ['outline', 'Outline'],
  ['source', 'Source'],
  ['cst', 'Syntax tree'],
  ['symbols', 'Symbols'],
  ['calls', 'Calls'],
  ['imports', 'Imports'],
  ['gaps', 'Gaps'],
];

/** Attributes shown as chips on an outline node; the rest only with "all attributes". */
const CHIP_ATTRS = [
  'extends',
  'static',
  'async',
  'generator',
  'accessor',
  'access',
  'readonly',
  'pattern',
  'from',
  'aliasOf',
  'assignedTo',
  'scope',
  'isMethod',
];
/** Attributes never worth a chip: shown in the node line itself, or noise. */
const QUIET_ATTRS = new Set([
  'name',
  'baseName',
  'kind',
  'line',
  'endLine',
  'callable',
  'declaration',
]);

function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shortSymbol(id) {
  if (!id) return '';
  const hash = id.indexOf('#');
  return hash >= 0 ? id.slice(hash + 1) : id;
}

export function initStructure(api) {
  const fileList = document.getElementById('structureFileList');
  const filterInput = document.getElementById('structureFilter');
  const header = document.getElementById('structureHeader');
  const stageTabs = document.getElementById('structureStageTabs');
  const body = document.getElementById('structureBody');
  const btnClones = document.getElementById('btnStructureClones');
  const btnRefresh = document.getElementById('btnStructureRefresh');
  if (!fileList || !body) return { load: () => undefined };

  const state = {
    files: [],
    loaded: false,
    path: undefined,
    file: undefined,
    stage: 'outline',
    allAttrs: false,
    highlight: undefined, // [startLine, endLine] in the Source stage
  };

  // --- the file list --------------------------------------------------------------------------

  function drawFiles() {
    const needle = (filterInput?.value ?? '').trim().toLowerCase();
    const shown = state.files.filter((f) => !needle || f.path.toLowerCase().includes(needle));
    if (shown.length === 0) {
      fileList.innerHTML = `<div class="structure-empty">${state.files.length ? 'No file matches.' : 'No source files found.'}</div>`;
      return;
    }
    let lastDir;
    const rows = [];
    for (const file of shown) {
      const slash = file.path.lastIndexOf('/');
      const dir = slash >= 0 ? file.path.slice(0, slash) : '';
      const name = slash >= 0 ? file.path.slice(slash + 1) : file.path;
      if (dir !== lastDir) {
        rows.push(`<div class="structure-dir">${esc(dir || '.')}</div>`);
        lastDir = dir;
      }
      rows.push(`
        <button type="button" class="structure-file${file.path === state.path ? ' active' : ''}${file.native ? '' : ' unwalkable'}"
          data-path="${esc(file.path)}" title="${esc(file.native ? file.path : `${file.path} (${file.language}: not parsed natively)`)}">
          <span class="structure-file-name">${esc(name)}</span>
          <span class="structure-file-lang">${esc(file.language)}</span>
        </button>`);
    }
    fileList.innerHTML = rows.join('');
  }

  async function loadFiles(refresh = false) {
    fileList.innerHTML = '<div class="structure-empty">Reading the project…</div>';
    try {
      const resp = await api.getStructureFiles(refresh);
      const panel = stateOf(resp);
      if (panel) return showStatePanel(fileList, panel);
      state.files = resp.files ?? [];
      state.loaded = true;
      drawFiles();
      if (!state.path) {
        const first = state.files.find((f) => f.native);
        if (first) void openFile(first.path);
        else showStatePanel(body, { state: 'empty', error: 'No file here is parsed natively.' });
      }
    } catch (err) {
      showStatePanel(fileList, unreachable(err));
    }
  }

  fileList.addEventListener('click', (e) => {
    const button = e.target.closest('.structure-file');
    if (button) void openFile(button.getAttribute('data-path'));
  });
  filterInput?.addEventListener('input', drawFiles);
  btnRefresh?.addEventListener('click', () => {
    state.path = undefined;
    void loadFiles(true);
  });

  // --- one file -------------------------------------------------------------------------------

  async function openFile(path) {
    state.path = path;
    state.highlight = undefined;
    drawFiles();
    body.innerHTML = '<div class="structure-empty">Walking the file…</div>';
    try {
      const resp = await api.getStructureFile(path);
      const panel = stateOf(resp);
      if (panel) {
        state.file = undefined;
        header.innerHTML = `<div class="structure-path">${esc(path)}</div>`;
        stageTabs.innerHTML = '';
        return showStatePanel(body, panel);
      }
      state.file = resp.file;
      drawFile();
    } catch (err) {
      showStatePanel(body, unreachable(err));
    }
  }

  function drawFile() {
    const file = state.file;
    if (!file) return;
    const facts = file.facts ?? {};
    const lines = file.source.split('\n').length - (file.source.endsWith('\n') ? 1 : 0);
    const stat = (value, label) =>
      `<div class="structure-stat"><span class="structure-stat-val">${esc(value)}</span><span class="structure-stat-label">${esc(label)}</span></div>`;
    header.innerHTML = `
      <div class="structure-path">${esc(file.path)} <span class="structure-lang">${esc(file.language)}</span>
        ${facts.hasSyntaxErrors ? '<span class="structure-warn">syntax errors</span>' : ''}</div>
      <div class="structure-stats">
        ${stat(lines, 'lines')}
        ${stat(file.cst.nodes, 'syntax nodes')}
        ${stat(file.stats.nodes, 'outline nodes')}
        ${stat((facts.symbols ?? []).length, 'symbols')}
        ${stat((facts.calls ?? []).length, 'calls')}
        ${stat((facts.imports ?? []).length, 'imports')}
      </div>`;
    stageTabs.innerHTML = STAGES.map(
      ([key, label]) =>
        `<button type="button" class="structure-stage${key === state.stage ? ' active' : ''}" data-stage="${key}">${esc(label)}</button>`,
    ).join('');
    drawStage();
  }

  stageTabs?.addEventListener('click', (e) => {
    const button = e.target.closest('.structure-stage');
    if (!button) return;
    state.stage = button.getAttribute('data-stage');
    if (state.stage !== 'source') state.highlight = undefined;
    drawFile();
  });

  function drawStage() {
    const file = state.file;
    const facts = file.facts ?? {};
    switch (state.stage) {
      case 'source':
        return drawSource(file);
      case 'cst':
        return drawCst(file);
      case 'symbols':
        return drawTable(
          facts.symbols ?? [],
          ['Lines', 'Kind', 'Name', 'Signature', 'Exported'],
          (s) => [
            lineLink(s.startLine, s.endLine),
            esc(s.kind),
            `<strong>${esc(s.name)}</strong>`,
            `<code>${esc(s.signature ?? '')}</code>`,
            s.exported ? '<span class="structure-yes">exported</span>' : '',
          ],
          'No symbols: plain values become symbols only when exported, documented or aliased.',
        );
      case 'calls':
        return drawTable(
          facts.calls ?? [],
          ['Line', 'From', 'Receiver', 'Callee', 'Kind'],
          (c) => [
            lineLink(c.line, c.line),
            c.from ? esc(shortSymbol(c.from)) : '<span class="structure-dim">&lt;module&gt;</span>',
            receiverText(c.receiver),
            `<strong>${esc(c.name)}</strong>`,
            c.kind === 'call' ? '' : esc(c.kind),
          ],
          'No calls.',
        );
      case 'imports':
        return drawImports(facts);
      case 'gaps':
        return drawGaps(facts);
      default:
        return drawOutline(file);
    }
  }

  function receiverText(receiver) {
    if (!receiver) return '';
    if (receiver.kind === 'name') return esc(receiver.name);
    if (receiver.kind === 'self') return 'this';
    return `<span class="structure-dim">&lt;${esc(receiver.kind)}&gt;</span>`;
  }

  function lineLink(start, end) {
    if (!start) return '';
    const label = end && end !== start ? `${start}–${end}` : `${start}`;
    return `<button type="button" class="structure-line" data-start="${start}" data-end="${end || start}" title="Show in the source">L${label}</button>`;
  }

  function drawTable(rows, heads, cells, emptyText) {
    if (rows.length === 0) {
      body.innerHTML = `<div class="structure-empty">${esc(emptyText)}</div>`;
      return;
    }
    body.innerHTML = `
      <div class="table-wrapper"><table class="data-table structure-table">
        <thead><tr>${heads.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
        <tbody>${rows
          .map(
            (row) =>
              `<tr>${cells(row)
                .map((c) => `<td>${c}</td>`)
                .join('')}</tr>`,
          )
          .join('')}</tbody>
      </table></div>`;
  }

  // Line links anywhere in the view open the source at that range.
  body.addEventListener('click', (e) => {
    const link = e.target.closest('.structure-line');
    if (link) {
      state.highlight = [Number(link.dataset.start), Number(link.dataset.end)];
      state.stage = 'source';
      drawFile();
      return;
    }
    const toggle = e.target.closest('.wx-toggle');
    if (toggle) {
      toggle.closest('.wx-node')?.classList.toggle('collapsed');
      return;
    }
    const clone = e.target.closest('.structure-clone-site');
    if (clone) {
      const path = clone.getAttribute('data-path');
      const line = Number(clone.getAttribute('data-line'));
      void openFile(path).then(() => {
        if (line) {
          state.highlight = [line, line];
          state.stage = 'source';
          drawFile();
        }
      });
    }
  });
  body.addEventListener('change', (e) => {
    if (e.target.id === 'structureAllAttrs') {
      state.allAttrs = e.target.checked;
      drawOutline(state.file);
    }
  });

  // --- stages ---------------------------------------------------------------------------------

  function drawSource(file) {
    const [from, to] = state.highlight ?? [0, -1];
    const lines = file.source.replace(/\n$/, '').split('\n');
    body.innerHTML = `<pre class="structure-source">${lines
      .map(
        (line, i) =>
          `<div class="src-line${i + 1 >= from && i + 1 <= to ? ' hl' : ''}" id="src-L${i + 1}"><span class="src-no">${i + 1}</span><span class="src-text">${esc(line) || ' '}</span></div>`,
      )
      .join('')}</pre>`;
    if (state.highlight) {
      document.getElementById(`src-L${from}`)?.scrollIntoView({ block: 'center' });
    }
  }

  function drawCst(file) {
    const kept = new Map(file.kept.map((k) => [k.kind, k.count]));
    const max = Math.max(1, ...file.cst.kinds.map((k) => k.count));
    const keptRows = file.cst.kinds.filter((k) => kept.has(k.kind));
    const otherRows = file.cst.kinds.filter((k) => !kept.has(k.kind));
    const bar = (k, isKept) => `
      <div class="cst-row${isKept ? ' kept' : ''}">
        <span class="cst-kind">${esc(k.kind)}</span>
        <span class="cst-bar"><span style="width:${Math.max(2, (k.count / max) * 100)}%"></span></span>
        <span class="cst-count">${k.count}${isKept ? ` <span class="structure-dim">→ ${kept.get(k.kind)} kept</span>` : ''}</span>
      </div>`;
    body.innerHTML = `
      <p class="structure-note">
        ${file.cst.nodes} named syntax nodes of ${file.cst.kinds.length} kinds, read by tree-sitter natively.
        The mapping keeps ${keptRows.length} kinds as ${file.stats.nodes} outline nodes (depth ${file.stats.deepest}${file.stats.omitted ? `, ${file.stats.omitted} cut off` : ''}).
      </p>
      <div class="cst-section-title">Kept as outline nodes</div>
      ${keptRows.map((k) => bar(k, true)).join('') || '<div class="structure-empty">None.</div>'}
      <div class="cst-section-title">Passed through (their children still count)</div>
      ${otherRows.map((k) => bar(k, false)).join('')}`;
  }

  function nodeHtml(node, depth) {
    const a = node.attrs;
    const name = a.name;
    const lines = a.line ? lineLink(Number(a.line), Number(a.endLine || a.line)) : '';
    const chips = state.allAttrs
      ? Object.entries(a)
          .filter(([k]) => !QUIET_ATTRS.has(k))
          .map(([k, v]) => `<span class="wx-chip"><span>${esc(k)}</span>${esc(v)}</span>`)
      : CHIP_ATTRS.filter(
          (k) => a[k] !== undefined && !(k === 'isMethod' && node.tag === 'method'),
        ).map((k) =>
          a[k] === 'true'
            ? `<span class="wx-chip flag">${esc(k)}</span>`
            : `<span class="wx-chip"><span>${esc(k)}</span>${esc(a[k])}</span>`,
        );
    const signature =
      !state.allAttrs && a.signature && a.signature !== name
        ? `<code class="wx-sig">${esc(a.signature)}</code>`
        : '';
    const hasKids = node.children.length > 0;
    return `
      <div class="wx-node${depth > 3 ? ' collapsed' : ''}" data-depth="${depth}">
        <div class="wx-head">
          ${hasKids ? '<button type="button" class="wx-toggle" aria-label="Expand or collapse"></button>' : '<span class="wx-toggle-space"></span>'}
          <span class="wx-tag wx-tag-${esc(node.tag)}">${esc(node.tag)}</span>
          ${name ? `<span class="wx-name">${esc(name)}</span>` : `<span class="structure-dim">&lt;${esc(a.kind ?? 'anonymous')}&gt;</span>`}
          ${signature}
          ${chips.join('')}
          <span class="wx-lines">${lines}</span>
        </div>
        ${hasKids ? `<div class="wx-children">${node.children.map((c) => nodeHtml(c, depth + 1)).join('')}</div>` : ''}
      </div>`;
  }

  function drawOutline(file) {
    body.innerHTML = `
      <div class="structure-toolbar">
        <span class="structure-note">The W-expression outline anvesa stores and queries with WQL. Click a line number to see the code.</span>
        <label class="structure-check"><input type="checkbox" id="structureAllAttrs" ${state.allAttrs ? 'checked' : ''}> all attributes</label>
      </div>
      <div class="wx-tree">${nodeHtml(file.outline, 0)}</div>`;
  }

  function drawImports(facts) {
    const imports = facts.imports ?? [];
    const exports = facts.exports ?? [];
    if (imports.length === 0 && exports.length === 0) {
      body.innerHTML = '<div class="structure-empty">No imports or exports.</div>';
      return;
    }
    const bindings = (list) =>
      (list ?? [])
        .map((b) =>
          b.imported === b.local
            ? esc(b.local)
            : `${esc(b.imported)} <span class="structure-dim">as</span> ${esc(b.local)}`,
        )
        .join(', ');
    body.innerHTML = `
      <div class="cst-section-title">Imports</div>
      ${
        imports.length
          ? `<div class="table-wrapper"><table class="data-table structure-table">
              <thead><tr><th>Line</th><th>Kind</th><th>From</th><th>Bindings</th></tr></thead>
              <tbody>${imports
                .map(
                  (i) =>
                    `<tr><td>${lineLink(i.line, i.line)}</td><td>${esc(i.kind)}</td><td><code>${esc(i.specifier)}</code></td><td>${bindings(i.bindings) || '<span class="structure-dim">(side effect)</span>'}</td></tr>`,
                )
                .join('')}</tbody></table></div>`
          : '<div class="structure-empty">None.</div>'
      }
      <div class="cst-section-title">Export clauses</div>
      ${
        exports.length
          ? `<div class="table-wrapper"><table class="data-table structure-table">
              <thead><tr><th>Line</th><th>Local</th><th>Exported as</th></tr></thead>
              <tbody>${exports
                .map(
                  (x) =>
                    `<tr><td>${lineLink(x.line, x.line)}</td><td>${esc(x.local)}</td><td>${esc(x.name)}</td></tr>`,
                )
                .join('')}</tbody></table></div>`
          : '<div class="structure-empty">None (declarations exported in place are marked on their symbols).</div>'
      }`;
  }

  function drawGaps(facts) {
    const gaps = facts.gaps ?? {};
    const rows = [
      [
        'Calls with no name to follow',
        gaps.unnamedCalls ?? 0,
        'computed callees such as a[k]() or f()()',
      ],
      [
        'Imports with a computed path',
        gaps.computedImports ?? 0,
        'import(x) or require(x) with x not a string',
      ],
      ['Imports read for this language', facts.importsSupported ? 'yes' : 'no', ''],
      [
        'Syntax errors',
        facts.hasSyntaxErrors ? 'yes' : 'no',
        'what was read before the error is still used',
      ],
    ];
    body.innerHTML = `
      <p class="structure-note">What the extractor saw but could not follow. Each one is a place the graph is silent.</p>
      <div class="table-wrapper"><table class="data-table structure-table">
        <tbody>${rows
          .map(
            ([label, value, note]) =>
              `<tr><td>${esc(label)}</td><td><strong>${esc(value)}</strong></td><td class="structure-dim">${esc(note)}</td></tr>`,
          )
          .join('')}</tbody></table></div>`;
  }

  // --- clones across the project --------------------------------------------------------------

  async function showClones() {
    state.path = undefined;
    state.file = undefined;
    drawFiles();
    header.innerHTML = '<div class="structure-path">Functions with the same shape</div>';
    stageTabs.innerHTML = '';
    body.innerHTML = '<div class="structure-empty">Walking every file…</div>';
    try {
      const resp = await api.getStructureClones();
      const panel = stateOf(resp);
      if (panel) return showStatePanel(body, panel);
      const groups = resp.groups ?? [];
      header.innerHTML = `
        <div class="structure-path">Functions with the same shape</div>
        <div class="structure-note">Bodies that match once names and literals are set aside: ${groups.length} group(s) across ${resp.files} file(s).
          ${(resp.skipped ?? []).length ? `<span title="${esc(resp.skipped.map((s) => `${s.path}: ${s.reason}`).join('\n'))}">${resp.skipped.length} file(s) not read (hover for why).</span>` : ''}</div>`;
      if (groups.length === 0) {
        body.innerHTML = '<div class="structure-empty">No two functions share a shape.</div>';
        return;
      }
      body.innerHTML = groups
        .map(
          (g) => `
          <div class="structure-clone">
            <div class="structure-clone-head">shape <code>${esc(g.key)}</code> · ${g.shapeNodes ?? '?'} nodes · ${g.occurrences.length} places</div>
            ${g.occurrences
              .map(
                (o) => `
              <button type="button" class="structure-clone-site" data-path="${esc(o.path)}" data-line="${o.startLine ?? ''}">
                <span class="wx-tag wx-tag-${esc(o.tag)}">${esc(o.tag)}</span>
                <span class="wx-name">${esc(o.name ?? '<anonymous>')}</span>
                <span class="structure-dim">${esc(o.path)}:${o.startLine ?? '?'}</span>
              </button>`,
              )
              .join('')}
          </div>`,
        )
        .join('');
    } catch (err) {
      showStatePanel(body, unreachable(err));
    }
  }

  btnClones?.addEventListener('click', () => void showClones());

  return {
    /** Read the file list the first time the view is opened. */
    load() {
      if (!state.loaded) void loadFiles();
    },
  };
}
