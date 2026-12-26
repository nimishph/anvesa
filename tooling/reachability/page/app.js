// The reachability graph page. Data comes from server.ts: /api/graph (the analysis), /api/state
// and /api/events (progress, and a new graph in live mode) and /api/run (one leaf run for real).

const NS = 'http://www.w3.org/2000/svg';
const ROW = 26;
const TOP = 70;
const X = {
  root: 30,
  cmd: 150,
  sub: 300,
  opt: 440,
  ready: 900,
  entry: 1180,
  pkg: 1580,
  core: 1820,
  rust: 2040,
  crate: 2360,
};
const W = {
  root: 92,
  cmd: 118,
  sub: 112,
  ready: 64,
  entry: 300,
  pkg: 130,
  core: 150,
  rust: 250,
  crate: 130,
};
/** Option chips drawn inline before the rest fold into a `+n` chip; the panel lists them all. */
const VISIBLE_CHIPS = 4;
const PKG_ORDER = [
  'retriever',
  'indexer',
  'dense',
  'structural',
  'syntax',
  'embedder',
  'eval',
  'ui',
  'tooling',
];
const SERVERS = new Set(['ui', 'mcp']);
/** Arguments that make sense in the fixture project, where the defaults below would be refused. */
const FIXTURE_ARGV = {
  'cmd:channel/show#ready': ['channel', 'show', 'symbols'],
  'cmd:channel/test#ready': ['channel', 'test', 'symbols', 'src/greet.ts'],
  'cmd:channel/index#ready': ['channel', 'index', 'symbols'],
  'cmd:mapping/show#ready': ['mapping', 'show', 'typescript'],
  'cmd:mapping/audit#ready': ['mapping', 'audit', 'typescript'],
  'cmd:mapping/refine#ready': ['mapping', 'refine', 'typescript'],
  'cmd:mapping/fork#ready': ['mapping', 'fork', 'typescript'],
  'cmd:mapping/train#ready': ['mapping', 'train', 'typescript', '--samples', 'src'],
  'cmd:model/use#ready': ['model', 'use', 'anvesa-code-150m'],
  'cmd:model/verify#ready': ['model', 'verify', 'anvesa-code-150m'],
  'cmd:retrieve#ready': ['retrieve', 'symbols', 'greet'],
  'cmd:diagnose#ready': ['diagnose', 'greet', '--expect', 'src/greet.ts'],
};
const DEFAULT_ARGS = {
  symbol: 'greet',
  question: 'greet',
  q: 'greet',
  query: 'greet',
  wql: '//function',
  path: 'src/greet.ts',
  file: 'src/greet.ts',
  dir: 'src',
  name: 'x',
};

const state = {
  graph: undefined,
  selected: undefined,
  runs: new Map(),
  running: new Set(),
  filter: '',
  view: { k: 1, x: 0, y: 0 },
  els: new Map(),
  pkgEls: new Map(),
  entryEls: new Map(),
  napiEls: new Map(),
  crateEls: new Map(),
  loop: undefined,
  polling: false,
};

// Over the network the server wants its token: taken from the URL once, then kept for this tab.
const TOKEN =
  new URLSearchParams(location.search).get('token') ?? sessionStorage.getItem('reach-token');
if (TOKEN) sessionStorage.setItem('reach-token', TOKEN);
const realFetch = window.fetch.bind(window);
window.fetch = (input, init = {}) =>
  realFetch(
    input,
    TOKEN ? { ...init, headers: { ...(init.headers ?? {}), 'x-reach-token': TOKEN } } : init,
  );

const $ = (id) => document.getElementById(id);

/** A link that opens the file at the line in VS Code. */
function src(path, line, text) {
  const root = (state.graph?.root ?? '').replaceAll('\\', '/');
  if (!path || !root) return text;
  const href = encodeURI(`vscode://file/${root}/${path}${line ? `:${line}` : ''}`);
  return html('a', { class: 'src', href, title: `open ${path}${line ? `:${line}` : ''}` }, text);
}
const viewport = $('viewport');
const svg = $('graph');

function el(tag, attrs = {}, parent) {
  const node = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== undefined) node.setAttribute(key, String(value));
  }
  if (parent) parent.appendChild(node);
  return node;
}

function html(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value !== undefined) node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const textWidth = (text, size = 6.6) => Math.max(28, text.length * size + 16);
const shortId = (id) => {
  const [path, name] = id.split('#');
  const file = (path ?? '').split('/').pop();
  return name ? `${file}#${name}` : (file ?? id);
};

function track(leafId, node) {
  const list = state.els.get(leafId) ?? [];
  list.push(node);
  state.els.set(leafId, list);
  return node;
}

function curve(x1, y1, x2, y2) {
  const dx = Math.max(40, (x2 - x1) * 0.5);
  return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
}

function box(parent, { x, y, w, h = 20, label, sub, cls, title, rx = 5 }) {
  const g = el('g', { class: `node ${cls}`, transform: `translate(${x},${y - h / 2})` }, parent);
  el('rect', { width: w, height: h, rx }, g);
  const text = el('text', { x: 8, y: h / 2 }, g);
  text.textContent = label;
  if (sub) {
    const second = el('text', { x: w - 6, y: h / 2, class: 'sub', 'text-anchor': 'end' }, g);
    second.textContent = sub;
  }
  if (title) el('title', {}, g).textContent = title;
  return g;
}

// ---------------------------------------------------------------------------------------------
// Layout and drawing

function render() {
  const graph = state.graph;
  viewport.replaceChildren();
  state.els = new Map();
  state.pkgEls = new Map();
  state.entryEls = new Map();
  if (!graph) return;

  const tree = new Map(graph.tree.map((node) => [node.id, node]));
  const leaves = graph.leaves;
  const height = TOP + leaves.length * ROW + 40;

  const bands = el('g', {}, viewport);
  const edgesTree = el('g', {}, viewport);
  const edgesLong = el('g', {}, viewport);
  const edgesSdk = el('g', {}, viewport);
  const nodes = el('g', {}, viewport);
  const marks = el('g', {}, viewport);

  // Column headings and bands.
  const columns = [
    ['CLI', X.root, W.root],
    ['command', X.cmd, W.cmd],
    ['subcommand', X.sub, W.sub],
    ['options', X.opt, X.ready - X.opt - 20],
    ['ready', X.ready, W.ready],
    ['SDK entry', X.entry, W.entry],
    ['SDK package', X.pkg, W.pkg],
    ['core · native', X.core, W.core],
    ['Rust · napi', X.rust, W.rust],
    ['crates', X.crate, W.crate],
  ];
  for (const [title, x, w] of columns) {
    el(
      'rect',
      { class: 'band', x: x - 8, y: TOP - 36, width: w + 16, height: height - TOP + 36, rx: 8 },
      bands,
    );
    el('text', { class: 'col-title', x, y: TOP - 20 }, bands).textContent = title;
  }

  // Leaf rows, and the tree nodes above each.
  const rowOf = new Map(leaves.map((leaf, index) => [leaf.id, TOP + index * ROW]));
  const commandRows = new Map();
  const chainOf = (leaf) => {
    const chain = [];
    for (let at = tree.get(leaf.id); at; at = at.parent ? tree.get(at.parent) : undefined)
      chain.unshift(at);
    return chain;
  };
  for (const leaf of leaves) {
    const command = chainOf(leaf).find((node) => node.kind === 'command');
    if (!command) continue;
    const list = commandRows.get(command.id) ?? [];
    list.push(rowOf.get(leaf.id));
    commandRows.set(command.id, list);
  }
  const rootY = (TOP + height - 40) / 2;
  const rootNode = box(nodes, {
    x: X.root,
    y: rootY,
    w: W.root,
    h: 34,
    label: 'anvesa',
    cls: 'root',
    rx: 8,
  });
  state.rootEl = rootNode;

  const commandY = new Map();
  for (const [id, rows] of commandRows) {
    const y = rows.reduce((a, b) => a + b, 0) / rows.length;
    commandY.set(id, y);
    const node = tree.get(id);
    const g = box(nodes, {
      x: X.cmd,
      y,
      w: W.cmd,
      label: node.label,
      cls: 'command',
      title: node.summary,
    });
    g.dataset.command = id;
    el(
      'path',
      { class: 'edge tree', d: curve(X.root + W.root, rootY, X.cmd, y) },
      edgesTree,
    ).dataset.command = id;
  }

  // SDK entries, packages and core.
  const entryList = [...new Set(leaves.flatMap((leaf) => leaf.entries))]
    .map((index) => ({ index, info: graph.symbols[index] }))
    .filter(({ info }) => info)
    .sort(
      (a, b) => pkgRank(a.info.pkg) - pkgRank(b.info.pkg) || a.info.id.localeCompare(b.info.id),
    );
  const entrySpan = Math.max(height - TOP - 40, entryList.length * 18);
  const entryStep = entryList.length > 1 ? entrySpan / (entryList.length - 1) : 0;
  const entryY = new Map();
  for (const [i, { index }] of entryList.entries()) entryY.set(index, TOP + i * entryStep);

  const broken = brokenNodes(graph);
  const packages = [...new Set(leaves.flatMap((leaf) => Object.keys(leaf.packages)))].filter(
    (pkg) => pkg !== 'cli' && pkg !== 'core' && pkg !== 'native',
  );
  packages.sort((a, b) => pkgRank(a) - pkgRank(b));
  const pkgY = new Map();
  const pkgStep = (height - TOP - 40) / Math.max(1, packages.length);
  for (const [i, pkg] of packages.entries()) pkgY.set(pkg, TOP + pkgStep * (i + 0.5));
  const coreY = { core: rootY - 40, native: rootY + 40 };

  for (const pkg of packages) {
    const bad = broken.pkgs.has(pkg);
    const g = box(nodes, {
      x: X.pkg,
      y: pkgY.get(pkg),
      w: W.pkg,
      h: 30,
      label: pkg,
      cls: `pkg ${bad ? 'bad' : ''}`,
      rx: 7,
      title: bad ? `something reached in ${pkg} is broken` : `${pkg} package`,
    });
    state.pkgEls.set(pkg, [g]);
    for (const target of ['core', 'native']) {
      const edge = el(
        'path',
        { class: 'edge core', d: curve(X.pkg + W.pkg, pkgY.get(pkg), X.core, coreY[target]) },
        edgesSdk,
      );
      state.pkgEls.get(pkg).push(edge);
    }
  }
  for (const target of ['core', 'native']) {
    const bad = target === 'native' ? !graph.native.ok : broken.pkgs.has('core');
    const g = box(nodes, {
      x: X.core,
      y: coreY[target],
      w: W.core,
      h: 34,
      label: target === 'core' ? 'core' : 'native addon',
      sub: target === 'native' ? (graph.native.ok ? 'loads' : 'missing') : undefined,
      cls: `${target} ${bad ? 'bad' : ''}`,
      rx: 8,
      title: target === 'native' ? graph.native.message : 'core package: errors, deadlines, limits',
    });
    state.pkgEls.set(target, [g]);
  }

  // Across the native addon: the #[napi] functions reached, and the crates they go on into.
  const napiList = graph.rust?.napi ?? [];
  const napiStep = (height - TOP - 40) / Math.max(1, napiList.length);
  const crates = [...new Set(napiList.flatMap((napi) => napi.crates))].sort();
  const crateStep = (height - TOP - 40) / Math.max(1, crates.length);
  const crateY = new Map(crates.map((crate, i) => [crate, TOP + crateStep * (i + 0.5)]));
  const badCrates = new Set();
  for (const napi of napiList) {
    for (const node of napi.broken) {
      const crate = graph.symbols[node]?.path.split('/')[1];
      if (crate) badCrates.add(crate);
    }
  }
  for (const crate of crates) {
    const g = box(nodes, {
      x: X.crate,
      y: crateY.get(crate),
      w: W.crate,
      h: 30,
      label: crate.replace(/^anvesa-/, ''),
      cls: `crate ${badCrates.has(crate) ? 'bad' : ''}`,
      rx: 7,
      title: `crates/${crate}`,
    });
    state.crateEls.set(crate, [g]);
  }
  for (const [i, napi] of napiList.entries()) {
    const info = graph.symbols[napi.node];
    const y = TOP + napiStep * (i + 0.5);
    const bad = napi.broken.length > 0;
    const g = box(nodes, {
      x: X.rust,
      y,
      w: W.rust,
      h: 18,
      label: info.name,
      sub: `${napi.leaves} leaves`,
      cls: `napi ${bad ? 'bad' : ''}`,
      title: `${info.path}:${info.line}\nreaches ${napi.crates.join(', ') || 'only the napi crate'}${bad ? `\nbroken below: ${napi.broken.map((n) => graph.symbols[n]?.id).join(', ')}` : ''}`,
      rx: 4,
    });
    const list = [g];
    list.push(
      el(
        'path',
        { class: 'edge core', d: curve(X.core + W.core, coreY.native, X.rust, y) },
        edgesSdk,
      ),
    );
    for (const crate of napi.crates) {
      list.push(
        el(
          'path',
          { class: 'edge sdk', d: curve(X.rust + W.rust, y, X.crate, crateY.get(crate)) },
          edgesSdk,
        ),
      );
    }
    state.napiEls.set(napi.node, list);
  }

  for (const { index, info } of entryList) {
    const y = entryY.get(index);
    const bad = broken.nodes.has(index);
    const g = box(nodes, {
      x: X.entry,
      y,
      w: W.entry,
      h: 16,
      label: shortId(info.id),
      cls: `entry ${bad ? 'bad' : ''}`,
      title: `${info.id}\n${info.path}:${info.line}`,
      rx: 4,
    });
    const target =
      info.pkg === 'core' || info.pkg === 'native' ? coreY[info.pkg] : pkgY.get(info.pkg);
    const toX = info.pkg === 'core' || info.pkg === 'native' ? X.core : X.pkg;
    const edge =
      target === undefined
        ? undefined
        : el('path', { class: 'edge sdk', d: curve(X.entry + W.entry, y, toX, target) }, edgesSdk);
    state.entryEls.set(index, [g, edge].filter(Boolean));
  }

  // Per leaf: subcommand, option chain, ready node, long edges.
  for (const leaf of leaves) {
    const y = rowOf.get(leaf.id);
    const chain = chainOf(leaf);
    const command = chain.find((node) => node.kind === 'command');
    const sub = chain.find((node) => node.kind === 'sub');
    const options = chain.filter((node) => node.kind === 'option');
    let prevX = X.cmd + W.cmd;
    let prevY = commandY.get(command.id);

    if (sub) {
      const g = track(
        leaf.id,
        box(nodes, { x: X.sub, y, w: W.sub, label: sub.label, cls: 'sub-cmd' }),
      );
      g.dataset.leaf = leaf.id;
      track(
        leaf.id,
        el('path', { class: 'edge tree', d: curve(prevX, prevY, X.sub, y) }, edgesTree),
      );
      prevX = X.sub + W.sub;
      prevY = y;
    }
    let x = X.opt;
    const shown = options.slice(0, VISIBLE_CHIPS);
    const folded = options.length - shown.length;
    const chips = shown.map((option) => option.label);
    if (folded > 0) chips.push(`+${folded}`);
    for (const label of chips) {
      const w = textWidth(label, 6.2);
      track(leaf.id, el('path', { class: 'edge tree', d: curve(prevX, prevY, x, y) }, edgesTree));
      const title = label.startsWith('+') ? options.map((option) => option.label).join(' ') : label;
      track(leaf.id, box(nodes, { x, y, w, h: 17, label, cls: 'option', title, rx: 9 }));
      prevX = x + w;
      prevY = y;
      x += w + 10;
    }
    track(
      leaf.id,
      el(
        'path',
        { class: 'edge tree', d: curve(prevX, prevY, X.ready, y), 'marker-end': 'url(#arrow)' },
        edgesTree,
      ),
    );
    const ready = track(
      leaf.id,
      box(nodes, {
        x: X.ready,
        y,
        w: W.ready,
        label: 'ready',
        cls: `ready ${leaf.closed ? '' : 'bad'}`,
        title: `anvesa ${leaf.argv.join(' ')}\n${leaf.closed ? 'closes back to the CLI' : 'broken'}`,
      }),
    );
    ready.dataset.leaf = leaf.id;
    ready.addEventListener('click', (event) => {
      event.stopPropagation();
      select(leaf.id);
    });
    track(
      leaf.id,
      el(
        'path',
        {
          class: 'edge tree',
          d: curve(X.cmd + W.cmd, commandY.get(command.id), sub ? X.sub : X.opt, y),
        },
        edgesTree,
      ),
    ).style.display = sub ? 'none' : '';

    for (const index of leaf.entries) {
      const ey = entryY.get(index);
      if (ey === undefined) continue;
      track(
        leaf.id,
        el(
          'path',
          {
            class: `edge long ${leaf.closed ? 'ok' : 'bad'}`,
            d: curve(X.ready + W.ready, y, X.entry, ey),
          },
          edgesLong,
        ),
      );
    }
    if (leaf.entries.length === 0 && leaf.needsNative) {
      track(
        leaf.id,
        el(
          'path',
          {
            class: `edge long ${leaf.closed ? 'ok' : 'bad'}`,
            d: curve(X.ready + W.ready, y, X.core, coreY.native),
          },
          edgesLong,
        ),
      );
    }
    const mark = el('circle', { class: 'runmark', cx: X.ready + W.ready + 9, cy: y, r: 5 }, marks);
    mark.style.display = 'none';
    mark.dataset.leaf = leaf.id;
    track(leaf.id, mark);
  }

  // The loop: from the bottom of the stack back to the CLI.
  const closed = leaves.filter((leaf) => leaf.closed).length;
  const loopTop = TOP - 52;
  const endX = crates.length > 0 ? X.crate + W.crate : X.core + W.core;
  const endY = crates.length > 0 ? crateY.get(crates[0]) : coreY.core;
  const loopPath = `M${endX},${endY} C${endX + 120},${endY} ${endX + 120},${loopTop} ${endX - 200},${loopTop} L${X.root + 60},${loopTop} C${X.root - 20},${loopTop} ${X.root - 20},${rootY - 17} ${X.root + 20},${rootY - 17}`;
  state.loop = el(
    'path',
    {
      class: `edge loop ${closed === leaves.length ? 'ok' : 'ok'}`,
      d: loopPath,
      'marker-end': 'url(#arrow-ok)',
    },
    viewport,
  );
  const loopLabel = el(
    'text',
    { class: 'col-title', x: (X.root + X.core) / 2, y: loopTop - 8, 'text-anchor': 'middle' },
    viewport,
  );
  loopLabel.textContent = `return to the CLI loop · ${closed} of ${leaves.length} paths close`;
  state.loopLabel = loopLabel;

  state.layout = { rowOf, entryY, pkgY, coreY, crateY, height, rootY };
  applyFilter();
  applyRuns();
  if (state.selected) select(state.selected, false);
}

function pkgRank(pkg) {
  const at = PKG_ORDER.indexOf(pkg);
  return at < 0 ? PKG_ORDER.length : at;
}

function brokenNodes(graph) {
  const nodes = new Set();
  const pkgs = new Set();
  for (const leaf of graph.leaves) {
    for (const broken of leaf.broken) {
      nodes.add(broken.node);
      const info = graph.symbols[broken.node];
      if (info) pkgs.add(info.pkg);
      // The SDK entry on the way to it is where the path leaves the CLI.
      for (const step of broken.chain) if (leaf.entries.includes(step)) nodes.add(step);
    }
  }
  return { nodes, pkgs };
}

// ---------------------------------------------------------------------------------------------
// Selection, filter and runs

function select(leafId, scroll = true) {
  const graph = state.graph;
  const leaf = graph?.leaves.find((candidate) => candidate.id === leafId);
  for (const node of viewport.querySelectorAll('.hl')) node.classList.remove('hl');
  for (const node of viewport.querySelectorAll('.xmark')) node.remove();
  if (!leaf) {
    state.selected = undefined;
    viewport.classList.remove('focused');
    renderPanel(undefined);
    return;
  }
  state.selected = leafId;
  viewport.classList.add('focused');
  const command = graph.tree.find((node) => node.id === leaf.id.split('/')[0].split('#')[0]);
  for (const node of state.els.get(leafId) ?? []) node.classList.add('hl');
  for (const node of viewport.querySelectorAll(`[data-command="${command?.id}"]`))
    node.classList.add('hl');
  state.rootEl.classList.add('hl');
  for (const index of leaf.entries)
    for (const node of state.entryEls.get(index) ?? []) node.classList.add('hl');
  for (const pkg of Object.keys(leaf.packages)) {
    for (const node of state.pkgEls.get(pkg) ?? []) node.classList.add('hl');
  }
  const reached = new Set(leaf.closure);
  for (const napi of graph.rust?.napi ?? []) {
    if (!reached.has(napi.node)) continue;
    for (const node of state.napiEls.get(napi.node) ?? []) node.classList.add('hl');
    for (const crate of napi.crates)
      for (const node of state.crateEls.get(crate) ?? []) node.classList.add('hl');
  }
  const run = state.runs.get(leafId);
  const returns = leaf.closed && (!run || run.returned);
  state.loop.classList.toggle('open', !returns);
  state.loop.setAttribute('marker-end', returns ? 'url(#arrow-ok)' : '');
  state.loop.classList.add('hl');
  state.loopLabel.textContent = returns
    ? `anvesa ${leaf.argv.join(' ')} returns to the CLI loop`
    : `anvesa ${leaf.argv.join(' ')} never returns to the CLI: ${!leaf.closed ? 'broken in the code' : 'failed when run'}`;
  state.loopLabel.classList.add('hl');
  // Mark where it breaks.
  const { pkgY, coreY, crateY } = state.layout;
  const marked = new Set();
  for (const broken of leaf.broken) {
    const info = graph.symbols[broken.node];
    const crate = info?.path.startsWith('crates/') ? info.path.split('/')[1] : undefined;
    if (crate && crateY.has(crate)) {
      if (marked.has(crate)) continue;
      marked.add(crate);
      el(
        'text',
        { class: 'xmark hl', x: X.crate + W.crate + 8, y: crateY.get(crate) + 5 },
        viewport,
      ).textContent = '✕';
      continue;
    }
    if (!info || marked.has(info.pkg)) continue;
    marked.add(info.pkg);
    const y = info.pkg === 'core' || info.pkg === 'native' ? coreY[info.pkg] : pkgY.get(info.pkg);
    const x = (info.pkg === 'core' || info.pkg === 'native' ? X.core + W.core : X.pkg + W.pkg) + 8;
    if (y !== undefined) el('text', { class: 'xmark hl', x, y: y + 5 }, viewport).textContent = '✕';
  }
  for (const frame of run?.frames ?? []) {
    if (frame.node === undefined) continue;
    const info = graph.symbols[frame.node];
    if (!info) continue;
    for (const node of state.pkgEls.get(info.pkg) ?? []) node.classList.add('hl');
  }
  if (scroll) {
    const y = state.layout.rowOf.get(leafId);
    if (y !== undefined && !isVisible(y)) centerOn(y);
  }
  renderPanel(leaf);
}

function applyFilter() {
  const query = state.filter.trim().toLowerCase();
  for (const leaf of state.graph?.leaves ?? []) {
    const text =
      `${leaf.argv.join(' ')} ${leaf.options.map((option) => `--${option}`).join(' ')} ${leaf.command}`.toLowerCase();
    const hidden = query !== '' && !text.includes(query);
    for (const node of state.els.get(leaf.id) ?? []) node.classList.toggle('filtered', hidden);
  }
}

function applyRuns() {
  for (const mark of viewport.querySelectorAll('.runmark')) {
    const leafId = mark.dataset.leaf;
    const run = state.runs.get(leafId);
    const pending = state.running.has(leafId);
    mark.style.display = run || pending ? '' : 'none';
    mark.classList.toggle('pending', pending);
    mark.classList.toggle('ok', !pending && run?.outcome === 'returned');
    mark.classList.toggle('warn', !pending && run?.outcome === 'handled');
    mark.classList.toggle('bad', !pending && run !== undefined && !run.returned);
  }
  renderStats();
}

function defaultArgv(leaf) {
  if (FIXTURE_ARGV[leaf.id]) return [...FIXTURE_ARGV[leaf.id]];
  const args = [...leaf.argv];
  for (const want of leaf.wants) {
    if (!want.startsWith('<')) continue;
    const key = want.slice(1, -1).replace(/^'|'$/g, '');
    args.push(DEFAULT_ARGS[key] ?? 'x');
  }
  return args;
}

const quote = (arg) => (/[\s'"]/.test(arg) ? `'${arg.replace(/'/g, "'\\''")}'` : arg);

function splitArgs(text) {
  const out = [];
  const re = /'((?:[^']|'\\'')*)'|"([^"]*)"|(\S+)/g;
  for (let match = re.exec(text); match; match = re.exec(text)) {
    out.push(match[1] !== undefined ? match[1].replace(/'\\''/g, "'") : (match[2] ?? match[3]));
  }
  return out;
}

async function runLeaf(leaf, argv, where) {
  state.running.add(leaf.id);
  applyRuns();
  if (state.selected === leaf.id) renderPanel(leaf);
  try {
    const response = await fetch('/api/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ argv, where }),
    });
    const result = await response.json();
    state.runs.set(
      leaf.id,
      response.ok ? result : { returned: false, error: result.error, frames: [] },
    );
  } catch (failure) {
    state.runs.set(leaf.id, { returned: false, error: String(failure), frames: [] });
  } finally {
    state.running.delete(leaf.id);
    applyRuns();
    if (state.selected === leaf.id) select(leaf.id, false);
  }
}

async function runAll() {
  const leaves = (state.graph?.leaves ?? []).filter((leaf) => {
    const hidden = (state.els.get(leaf.id) ?? [])[0]?.classList.contains('filtered');
    return !hidden && !SERVERS.has(leaf.argv[0]);
  });
  const button = $('runall');
  button.disabled = true;
  let done = 0;
  for (const leaf of leaves) {
    showStatus(`running ${done + 1} of ${leaves.length}: anvesa ${defaultArgv(leaf).join(' ')}`);
    await runLeaf(leaf, defaultArgv(leaf), 'fixture');
    done += 1;
  }
  const count = (outcome) =>
    leaves.filter((leaf) => state.runs.get(leaf.id)?.outcome === outcome).length;
  const broken = leaves.length - count('returned') - count('handled');
  showStatus(
    `ran ${leaves.length} leaves: ${count('returned')} returned, ${count('handled')} returned a handled error, ${broken} broke (servers skipped)`,
    false,
    6000,
  );
  button.disabled = false;
}

// ---------------------------------------------------------------------------------------------
// Panel

function renderPanel(leaf) {
  const panel = $('panel');
  if (!leaf) {
    panel.replaceChildren(
      html(
        'div',
        { class: 'empty' },
        html('h2', {}, 'Pick a leaf'),
        html(
          'p',
          {},
          'Every ready node is one way to invoke the CLI. Its long edge goes into the SDK method it calls; the path is followed through the packages to core and the native addon, and closes back to anvesa only when nothing on it is broken.',
        ),
        html(
          'p',
          {},
          'Select one to see the chain, then Run it for real to check the return at runtime.',
        ),
      ),
    );
    return;
  }
  const graph = state.graph;
  const sym = (index) => graph.symbols[index];
  const run = state.runs.get(leaf.id);
  const pending = state.running.has(leaf.id);

  const totals = Object.entries(leaf.packages).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...totals.map(([, n]) => n));

  const argvInput = html('input', { type: 'text', value: defaultArgv(leaf).map(quote).join(' ') });
  const where = html(
    'select',
    {},
    html('option', { value: 'fixture' }, 'in a copy of the fixture project'),
    html('option', { value: 'project' }, 'in this project (read-only commands)'),
  );
  const runButton = html(
    'button',
    {
      class: 'primary',
      onclick: () => runLeaf(leaf, splitArgs(argvInput.value), where.value),
    },
    pending ? 'Running…' : 'Run',
  );
  if (pending) runButton.disabled = true;

  const parts = [
    html('h2', {}, `anvesa ${leaf.argv.join(' ')}`),
    html(
      'div',
      { class: 'row' },
      html(
        'span',
        { class: `badge ${leaf.closed ? 'ok' : 'bad'}` },
        leaf.closed ? 'closes back to the CLI' : 'broken',
      ),
      run
        ? html(
            'span',
            {
              class: `badge ${run.outcome === 'returned' ? 'ok' : run.outcome === 'handled' ? 'warn' : 'bad'}`,
            },
            run.outcome === 'returned'
              ? `ran: returned (${run.ms ?? '?'} ms)`
              : run.outcome === 'handled'
                ? `ran: handled error ${run.code ?? ''} (exit ${run.exit})`
                : `ran: broke, ${run.timedOut ? 'timed out' : `exit ${run.exit ?? '?'}`}`,
          )
        : html('span', { class: 'badge muted' }, 'not run'),
    ),
    html(
      'div',
      { class: 'meta mono' },
      src(
        leaf.path,
        leaf.lines[0]?.[0],
        `${leaf.path}:${leaf.lines.map(([a, b]) => `${a}-${b}`).join(',')}`,
      ),
    ),
    leaf.wants.length > 0 ? html('div', { class: 'meta' }, `takes ${leaf.wants.join(' ')}`) : null,

    html('h3', {}, `Options read (${leaf.options.length})`),
    leaf.options.length > 0
      ? html(
          'div',
          { class: 'chips' },
          leaf.options.map((option) => html('span', { class: 'chip' }, `--${option}`)),
        )
      : html(
          'div',
          { class: 'meta' },
          'none beyond the global ones (--root, --json, --no-network…)',
        ),

    html('h3', {}, 'Breaks'),
    leaf.closed
      ? html(
          'div',
          { class: 'ok-note' },
          `Nothing broken among the ${leaf.closure.length} functions it reaches.`,
        )
      : html(
          'div',
          {},
          leaf.local.map((problem) =>
            html(
              'div',
              { class: 'chain' },
              html(
                'b',
                {},
                'in ',
                src(problem.path, problem.line, `${problem.path}:${problem.line ?? ''}`),
              ),
              html('div', { class: 'problem' }, `${problem.category}: ${problem.message}`),
            ),
          ),
          leaf.broken.map((broken) =>
            html(
              'div',
              { class: 'chain' },
              html(
                'b',
                {},
                src(
                  sym(broken.node)?.path,
                  sym(broken.node)?.line,
                  shortId(sym(broken.node)?.id ?? '?'),
                ),
              ),
              broken.problems.map((problem) =>
                html(
                  'div',
                  { class: 'problem' },
                  `${problem.category}: ${problem.message}`,
                  problem.line
                    ? [
                        ' (',
                        src(problem.path, problem.line, `${problem.path}:${problem.line}`),
                        ')',
                      ]
                    : null,
                ),
              ),
              html(
                'ol',
                {},
                broken.chain.map((index) =>
                  html(
                    'li',
                    { title: sym(index)?.id },
                    `${shortId(sym(index)?.id ?? '?')}  `,
                    src(
                      sym(index)?.path,
                      sym(index)?.line,
                      `${sym(index)?.path ?? ''}:${sym(index)?.line ?? ''}`,
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),

    html('h3', {}, `SDK entries (${leaf.entries.length})`),
    leaf.entries.length > 0
      ? html(
          'div',
          { class: 'chips' },
          leaf.entries.map((index) =>
            html(
              'span',
              { class: 'chip', title: `${sym(index)?.path}:${sym(index)?.line}` },
              src(sym(index)?.path, sym(index)?.line, shortId(sym(index)?.id ?? '?')),
            ),
          ),
        )
      : html('div', { class: 'meta' }, 'calls nothing outside the CLI package'),
    html(
      'div',
      { class: 'meta' },
      `${leaf.frontier.length} SDK functions hand over to core · ${leaf.unresolved} calls the ${graph.resolver === 'index' ? 'index' : 'type checker'} could not resolve${leaf.ambiguous ? ` · ${leaf.ambiguous} ambiguous by name, not followed` : ''}`,
    ),

    (() => {
      const crossings = (graph.rust?.napi ?? []).filter((napi) => leaf.closure.includes(napi.node));
      return [
        html('h3', {}, `Into Rust (${crossings.length})`),
        crossings.length > 0
          ? html(
              'div',
              {},
              crossings.map((napi) =>
                html(
                  'div',
                  { class: `meta mono ${napi.broken.length > 0 ? 'problem' : ''}` },
                  src(sym(napi.node)?.path, sym(napi.node)?.line, sym(napi.node)?.name),
                  ` → ${napi.crates.join(', ') || 'napi crate only'}`,
                  napi.broken.length > 0
                    ? ` · broken: ${napi.broken.map((n) => shortId(sym(n)?.id ?? '?')).join(', ')}`
                    : '',
                ),
              ),
            )
          : html('div', { class: 'meta' }, 'calls no native function'),
      ];
    })(),

    html('h3', {}, `Reached, by package (${leaf.closure.length})`),
    html(
      'div',
      { class: 'bars' },
      totals.flatMap(([pkg, n]) => [
        html('span', {}, pkg),
        html(
          'div',
          {},
          html('div', { class: `bar ${pkg}`, style: `width:${Math.round((n / max) * 100)}%` }),
        ),
        html('span', { class: 'meta' }, String(n)),
      ]),
    ),

    html('h3', {}, 'Run it'),
    html('div', { class: 'runbox' }, argvInput, html('div', { class: 'row' }, where, runButton)),
    run ? renderRun(run) : null,
  ];
  panel.replaceChildren(...parts.flat().filter(Boolean));
}

function renderRun(run) {
  const graph = state.graph;
  if (run.error && !run.argv) return html('div', { class: 'problem' }, run.error);
  const mapped = run.frames.filter((frame) => frame.path);
  return html(
    'div',
    {},
    html('div', { class: 'meta mono' }, `$ anvesa ${run.argv.map(quote).join(' ')}`),
    run.steps.map((step) =>
      html(
        'div',
        { class: 'meta mono' },
        `setup: anvesa ${step.argv.join(' ')} → exit ${step.exit} (${step.ms} ms)`,
      ),
    ),
    run.code ? html('div', { class: 'problem' }, `error code ${run.code}`) : null,
    run.failures.map((failure) =>
      html('div', { class: 'problem' }, `${failure.name}: ${failure.message}`),
    ),
    mapped.length > 0
      ? html(
          'div',
          {},
          html('h3', {}, 'Where the return stopped'),
          html(
            'ol',
            { class: 'frames' },
            mapped.map((frame) =>
              html(
                'li',
                { class: frame.node !== undefined ? 'mapped' : '' },
                `${frame.fn}  `,
                src(frame.path, frame.line, `${frame.path}:${frame.line}`),
                frame.node !== undefined
                  ? `  → ${shortId(graph.symbols[frame.node]?.id ?? '')}`
                  : '',
              ),
            ),
          ),
        )
      : null,
    html(
      'h3',
      {},
      `stderr${run.stderr.omitted ? ` (last part; ${run.stderr.omitted} chars before)` : ''}`,
    ),
    html('pre', {}, run.stderr.text || '(empty)'),
    html(
      'h3',
      {},
      `stdout${run.stdout.omitted ? ` (last part; ${run.stdout.omitted} chars before)` : ''}`,
    ),
    html('pre', {}, run.stdout.text || '(empty)'),
  );
}

function renderStats() {
  const graph = state.graph;
  const stats = $('stats');
  if (!graph) {
    stats.replaceChildren();
    return;
  }
  const closed = graph.leaves.filter((leaf) => leaf.closed).length;
  const runs = [...state.runs.values()];
  const returned = runs.filter((run) => run.returned).length;
  const handled = runs.filter((run) => run.outcome === 'handled').length;
  const pills = [
    html(
      'span',
      { class: `pill ${closed === graph.leaves.length ? 'ok' : 'bad'}` },
      html('b', {}, `${closed}/${graph.leaves.length}`),
      'paths close',
    ),
    html(
      'span',
      { class: `pill ${graph.tsc.errors === 0 ? 'ok' : 'bad'}` },
      html('b', {}, graph.tsc.ran ? graph.tsc.errors : '–'),
      'type errors',
    ),
    html(
      'span',
      { class: `pill ${graph.native.ok ? 'ok' : 'bad'}` },
      html('b', {}, graph.native.ok ? 'ok' : 'missing'),
      'native addon',
    ),
    html(
      'span',
      {
        class: `pill ${graph.cargo?.status === 'ok' ? 'ok' : graph.cargo?.status === 'not-run' ? '' : 'bad'}`,
        title: graph.cargo?.message,
      },
      html(
        'b',
        {},
        graph.cargo?.status === 'not-run'
          ? '–'
          : graph.cargo?.status === 'ok'
            ? 'ok'
            : graph.cargo?.status === 'errors'
              ? graph.cargo.errors.length
              : '?',
      ),
      'cargo check',
    ),
    html(
      'span',
      {
        class: 'pill',
        title: `${graph.rust?.linked ?? 0} Rust calls matched by name; ${graph.rust?.external ?? 0} go to std or a dependency`,
      },
      html('b', {}, graph.rust?.napi.length ?? 0),
      'napi crossings',
    ),
    graph.warnings.length > 0
      ? html(
          'span',
          { class: 'pill', title: graph.warnings.map((w) => w.path).join('\n') },
          html('b', {}, graph.warnings.length),
          'parser warnings',
        )
      : null,
    runs.length > 0
      ? html(
          'span',
          { class: `pill ${returned === runs.length ? 'ok' : 'bad'}` },
          html('b', {}, `${returned}/${runs.length}`),
          `runs reached the CLI${handled ? ` (${handled} with a handled error)` : ''}`,
        )
      : null,
    html(
      'span',
      { class: 'pill', title: graph.generatedAt },
      'computed',
      html('b', {}, new Date(graph.generatedAt).toLocaleTimeString()),
    ),
  ];
  stats.replaceChildren(...pills.filter(Boolean));
}

// ---------------------------------------------------------------------------------------------
// Pan, zoom, fit

function applyView() {
  const { k, x, y } = state.view;
  viewport.setAttribute('transform', `translate(${x},${y}) scale(${k})`);
}

function fit() {
  const box = viewport.getBBox();
  const { width, height } = svg.getBoundingClientRect();
  if (!box.width || !box.height) return;
  const k = Math.min(width / (box.width + 60), height / (box.height + 60));
  state.view = { k, x: (width - box.width * k) / 2 - box.x * k, y: 20 - box.y * k };
  applyView();
}

function isVisible(y) {
  const { height } = svg.getBoundingClientRect();
  const screen = y * state.view.k + state.view.y;
  return screen > 40 && screen < height - 40;
}

function centerOn(y) {
  const { height } = svg.getBoundingClientRect();
  state.view.y = height / 2 - y * state.view.k;
  applyView();
}

svg.addEventListener(
  'wheel',
  (event) => {
    event.preventDefault();
    const rect = svg.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    const factor = Math.exp(-event.deltaY * 0.0015);
    const k = Math.min(4, Math.max(0.15, state.view.k * factor));
    state.view.x = px - ((px - state.view.x) * k) / state.view.k;
    state.view.y = py - ((py - state.view.y) * k) / state.view.k;
    state.view.k = k;
    applyView();
  },
  { passive: false },
);

let drag;
svg.addEventListener('pointerdown', (event) => {
  drag = { x: event.clientX, y: event.clientY, vx: state.view.x, vy: state.view.y, moved: false };
  svg.classList.add('panning');
});
window.addEventListener('pointermove', (event) => {
  if (!drag) return;
  const dx = event.clientX - drag.x;
  const dy = event.clientY - drag.y;
  if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
  state.view.x = drag.vx + dx;
  state.view.y = drag.vy + dy;
  applyView();
});
window.addEventListener('pointerup', () => {
  svg.classList.remove('panning');
  drag = undefined;
});
svg.addEventListener('click', (event) => {
  if (event.target === svg) select(undefined);
});

// ---------------------------------------------------------------------------------------------
// Recompute and loading

let statusTimer;
function showStatus(text, error = false, hideAfter) {
  const bar = $('status');
  bar.textContent = text;
  bar.classList.toggle('on', Boolean(text));
  bar.classList.toggle('error', error);
  clearTimeout(statusTimer);
  if (hideAfter) statusTimer = setTimeout(() => bar.classList.remove('on'), hideAfter);
}

async function loadGraph() {
  const response = await fetch('/api/graph');
  if (!response.ok) return false;
  const first = !state.graph;
  state.graph = await response.json();
  $('policy').value = state.graph.policy;
  $('resolver').value = state.graph.resolver;
  render();
  renderStats();
  if (first) fit();
  return true;
}

async function poll() {
  const button = $('recompute');
  state.polling = true;
  try {
    await pollLoop(button);
  } finally {
    state.polling = false;
  }
}

async function pollLoop(button) {
  for (;;) {
    const current = await (await fetch('/api/state')).json();
    if (current.busy) {
      button.disabled = true;
      showStatus(`recomputing · ${current.stage}`);
      await new Promise((resolve) => setTimeout(resolve, 600));
      continue;
    }
    button.disabled = false;
    if (current.error) showStatus(`recompute failed: ${current.error.split('\n')[0]}`, true);
    else showStatus(current.stage, false, 5000);
    if (!(await loadGraph())) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      continue;
    }
    return;
  }
}

// Live: the server says when it is rebuilding and when a new graph is ready.
function onState(current) {
  const live = $('live');
  live.checked = current.live;
  const label = live.closest('label');
  label.classList.toggle('on', current.live);
  label.classList.toggle('busy', current.busy);
  if (current.settings) $('cargo').checked = current.settings.cargo;
  if (state.polling) return;
  $('recompute').disabled = current.busy;
  if (current.busy) showStatus(`${current.live ? 'live · ' : ''}recomputing · ${current.stage}`);
  else if (current.live && current.changed.length > 0)
    showStatus(`live · ${current.changed.length} changed, rebuilding soon`);
}

function connect() {
  const query = TOKEN ? `?token=${encodeURIComponent(TOKEN)}` : '';
  const events = new EventSource(`/api/events${query}`);
  events.addEventListener('state', (event) => onState(JSON.parse(event.data)));
  events.addEventListener('graph', async () => {
    if (state.polling) return;
    await loadGraph();
    showStatus('live · graph updated', false, 4000);
  });
}

$('recompute').addEventListener('click', async () => {
  await fetch('/api/recompute', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      reindex: $('reindex').checked,
      policy: $('policy').value,
      resolver: $('resolver').value,
      cargo: $('cargo').checked,
    }),
  });
  await poll();
});
$('runall').addEventListener('click', runAll);
$('fit').addEventListener('click', fit);
$('filter').addEventListener('input', (event) => {
  state.filter = event.target.value;
  applyFilter();
});
$('live').addEventListener('change', async (event) => {
  await fetch('/api/live', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ on: event.target.checked }),
  });
});
window.addEventListener('resize', () => applyView());

poll();
connect();
