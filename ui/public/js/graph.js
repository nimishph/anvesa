/**
 * ANVESA UI — Code Graph & Architecture Visualizer
 * Physics-based interactive force graph on HTML5 Canvas.
 */

import { escapeHtml } from './search.js';
import { showStatePanel, stateOf, statePanelHtml, unreachable } from './state-panel.js';

export function initGraphVisualizer(_state, api) {
  const canvas = document.getElementById('graphCanvas');
  const symbolInput = document.getElementById('graphSymbolInput');
  const inspector = document.getElementById('nodeInspectorDrawer');
  const inspectorTitle = document.getElementById('inspectorSymbolTitle');
  const inspectorKind = document.getElementById('inspectorSymbolKind');
  const inspectorPath = document.getElementById('inspectorSymbolPath');
  const inspectorCallersCount = document.getElementById('inspectorCallersCount');
  const inspectorCalleesCount = document.getElementById('inspectorCalleesCount');
  const btnInspectorClose = document.getElementById('btnInspectorClose');
  const btnRefocusGraph = document.getElementById('btnRefocusGraph');

  // Subnav buttons & containers
  const btnSubCallGraph = document.getElementById('btnSubCallGraph');
  const btnSubRepomap = document.getElementById('btnSubRepomap');
  const btnSubRoutes = document.getElementById('btnSubRoutes');
  const viewCallGraph = document.getElementById('viewCallGraph');
  const viewRepomap = document.getElementById('viewRepomap');
  const viewRoutes = document.getElementById('viewRoutes');

  // Repomap & Routes containers
  const repomapTree = document.getElementById('repomapTree');
  const routesTableBody = document.getElementById('routesTableBody');
  const routesSearchInput = document.getElementById('routesSearchInput');

  if (!canvas) return;
  const ctx = canvas.getContext('2d');

  // Graph state
  let width = canvas.parentElement.clientWidth || 800;
  let height = canvas.parentElement.clientHeight || 640;
  let scale = 1;
  let panX = width / 2;
  let panY = height / 2;
  let isDragging = false;
  let dragNode = null;
  let lastMouseX = 0;
  let lastMouseY = 0;
  let hoveredNode = null;

  let nodes = [];
  let links = [];
  /** The answer drawn last, so Reset can lay it out again from the start. */
  let lastGraph = null;
  let activeNodeData = null;

  function resizeCanvas() {
    if (!canvas?.parentElement) return;
    const nextWidth = canvas.parentElement.clientWidth;
    const nextHeight = canvas.parentElement.clientHeight;
    // A hidden view measures 0 x 0: keep the last size until it is shown.
    if (!nextWidth || !nextHeight) return;
    // Keep the drawing centred where it was relative to the new size.
    panX += (nextWidth - width) / 2;
    panY += (nextHeight - height) / 2;
    width = nextWidth;
    height = nextHeight;
    canvas.width = width * window.devicePixelRatio;
    canvas.height = height * window.devicePixelRatio;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    // Set, not multiply: resizing again must not compound the scale.
    ctx.setTransform(window.devicePixelRatio, 0, 0, window.devicePixelRatio, 0, 0);
  }

  // The view starts hidden, so the canvas is sized when its container first gets a size, and
  // again whenever that size changes (a window resize, the view being shown).
  new ResizeObserver(resizeCanvas).observe(canvas.parentElement);
  resizeCanvas();

  // Load symbol into graph
  async function loadSymbolGraph(symName) {
    if (symbolInput) symbolInput.value = symName;

    let resp;
    try {
      resp = await api.getNeighbors(symName);
    } catch (err) {
      return showGraphPanel(unreachable(err));
    }
    if (!resp?.success || !resp.neighbors) {
      return showGraphPanel(stateOf(resp) ?? { state: 'error', error: `no graph for ${symName}` });
    }
    // A failure drawing the answer is this page's, not the server's: say so as it is.
    try {
      lastGraph = { data: resp.neighbors, name: symName };
      buildGraphStructure(resp.neighbors, symName);
    } catch (err) {
      showGraphPanel({ state: 'error', error: `could not draw the graph: ${err?.message ?? err}` });
    }
  }

  /** The edges of a page the server sends (`{ items, total }`); a bare array is taken as it is. */
  function edgesOf(page) {
    if (Array.isArray(page)) return page;
    return Array.isArray(page?.items) ? page.items : [];
  }

  /**
   * What a node needs from one edge: a caller edge names its symbol in `from`, a callee edge in
   * `to`, both as `path#name`. A caller with no `#` is a file's top level; a callee under
   * `global#` is outside the project, and one with no `#` is a name the linker could not resolve.
   */
  function endOf(edge, idKey) {
    const id = edge?.[idKey] ?? '';
    const hash = id.indexOf('#');
    const unresolved = edge?.kind === 'unresolved';
    const external = id.startsWith('global#') || edge?.kind === 'external';
    let name = edge?.symbol?.name ?? edge?.name ?? (hash >= 0 ? id.slice(hash + 1) : id);
    let kind = edge?.symbol?.kind ?? (external ? 'external' : 'function');
    if (hash < 0 && idKey === 'from') {
      name = `${id} (top level)`;
      kind = 'module';
    } else if (unresolved) {
      name = `${name} (unresolved)`;
      kind = 'unresolved';
    }
    const path = external || unresolved ? '' : (edge?.path ?? (hash >= 0 ? id.slice(0, hash) : id));
    return { name, kind, path };
  }

  function buildGraphStructure(data, rootName) {
    const note = document.getElementById('graphMessage');
    if (note) note.hidden = true;
    nodes = [];
    links = [];

    // Target Node (Center)
    const targetNode = {
      id: 'target',
      name: rootName,
      type: 'target',
      kind: data?.symbol?.kind || '',
      path: data?.symbol?.path || '',
      radius: 26,
      color: '#6366f1',
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      callersCount: data?.callers?.total ?? edgesOf(data?.callers).length,
      calleesCount: data?.callees?.total ?? edgesOf(data?.callees).length,
    };
    nodes.push(targetNode);

    // Callers (Incoming Links)
    const callers = edgesOf(data?.callers).map((edge) => endOf(edge, 'from'));
    callers.forEach((c, idx) => {
      const angle = (idx / Math.max(1, callers.length)) * Math.PI - Math.PI / 2;
      const dist = 160 + (idx % 2) * 30;
      const node = {
        id: `caller_${idx}`,
        name: c.name,
        type: 'caller',
        kind: c.kind || 'function',
        path: c.path || '',
        radius: 18,
        color: '#c084fc',
        x: Math.cos(angle) * dist,
        y: Math.sin(angle) * dist,
        vx: 0,
        vy: 0,
      };
      nodes.push(node);
      links.push({ source: node, target: targetNode, type: 'calls' });
    });

    // Callees (Outgoing Links)
    const callees = edgesOf(data?.callees).map((edge) => endOf(edge, 'to'));
    callees.forEach((c, idx) => {
      const angle = (idx / Math.max(1, callees.length)) * Math.PI + Math.PI / 2;
      const dist = 170 + (idx % 2) * 30;
      const node = {
        id: `callee_${idx}`,
        name: c.name,
        type: 'callee',
        kind: c.kind || 'function',
        path: c.path || '',
        radius: 18,
        color: '#06b6d4',
        x: Math.cos(angle) * dist,
        y: Math.sin(angle) * dist,
        vx: 0,
        vy: 0,
      };
      nodes.push(node);
      links.push({ source: targetNode, target: node, type: 'calls' });
    });

    // Neighbors (Amber)
    const neighbors = edgesOf(data?.neighbors);
    neighbors.forEach((n, idx) => {
      const node = {
        id: `neighbor_${idx}`,
        name: n.name,
        type: 'neighbor',
        kind: n.kind || 'symbol',
        path: n.path || '',
        radius: 15,
        color: '#f59e0b',
        x: (idx + 1) * 80 - 120,
        y: 220,
        vx: 0,
        vy: 0,
      };
      nodes.push(node);
      links.push({ source: targetNode, target: node, type: 'adjacent' });
    });

    panX = width / 2;
    panY = height / 2;
    scale = 1;
  }

  // Force simulation tick
  function simulatePhysics() {
    // Repulsion between nodes
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const dx = nodes[j].x - nodes[i].x;
        const dy = nodes[j].y - nodes[i].y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        if (dist < 280) {
          const force = ((280 - dist) / dist) * 0.08;
          if (nodes[i] !== dragNode && nodes[i].type !== 'target') {
            nodes[i].vx -= dx * force;
            nodes[i].vy -= dy * force;
          }
          if (nodes[j] !== dragNode && nodes[j].type !== 'target') {
            nodes[j].vx += dx * force;
            nodes[j].vy += dy * force;
          }
        }
      }
    }

    // Spring tension on links
    links.forEach((link) => {
      const dx = link.target.x - link.source.x;
      const dy = link.target.y - link.source.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const targetDist = 150;
      const force = (dist - targetDist) * 0.04;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;

      if (link.source !== dragNode && link.source.type !== 'target') {
        link.source.vx += fx;
        link.source.vy += fy;
      }
      if (link.target !== dragNode && link.target.type !== 'target') {
        link.target.vx -= fx;
        link.target.vy -= fy;
      }
    });

    // Update positions with damping
    nodes.forEach((n) => {
      if (n !== dragNode && n.type !== 'target') {
        n.x += n.vx;
        n.y += n.vy;
        n.vx *= 0.85;
        n.vy *= 0.85;
      }
    });
  }

  function renderGraph() {
    ctx.clearRect(0, 0, width, height);

    ctx.save();
    ctx.translate(panX, panY);
    ctx.scale(scale, scale);

    // Draw Links
    links.forEach((link) => {
      ctx.beginPath();
      ctx.moveTo(link.source.x, link.source.y);
      ctx.lineTo(link.target.x, link.target.y);

      if (link.type === 'calls') {
        ctx.strokeStyle =
          link.source.type === 'caller' ? 'rgba(192, 132, 252, 0.45)' : 'rgba(6, 182, 212, 0.45)';
        ctx.lineWidth = 2;
      } else {
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.3)';
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1.5;
      }
      ctx.stroke();
      ctx.setLineDash([]);

      // Draw Arrow head
      const angle = Math.atan2(link.target.y - link.source.y, link.target.x - link.source.x);
      const headDist = link.target.radius + 6;
      const arrowX = link.target.x - Math.cos(angle) * headDist;
      const arrowY = link.target.y - Math.sin(angle) * headDist;

      ctx.beginPath();
      ctx.moveTo(arrowX, arrowY);
      ctx.lineTo(
        arrowX - 8 * Math.cos(angle - Math.PI / 6),
        arrowY - 8 * Math.sin(angle - Math.PI / 6),
      );
      ctx.lineTo(
        arrowX - 8 * Math.cos(angle + Math.PI / 6),
        arrowY - 8 * Math.sin(angle + Math.PI / 6),
      );
      ctx.fillStyle = ctx.strokeStyle;
      ctx.fill();
    });

    // Draw Nodes
    nodes.forEach((n) => {
      const isHovered = hoveredNode === n;
      const isTarget = n.type === 'target';

      // Outer glow for target or hover
      if (isTarget || isHovered) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius + (isHovered ? 8 : 12), 0, Math.PI * 2);
        ctx.fillStyle = isTarget ? 'rgba(99, 102, 241, 0.25)' : 'rgba(6, 182, 212, 0.25)';
        ctx.fill();
      }

      // Node body
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
      ctx.fillStyle = n.color;
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = isHovered ? 3 : 1.5;
      ctx.stroke();

      // Node label
      ctx.font = isTarget
        ? '600 13px "JetBrains Mono", monospace'
        : '500 11px "JetBrains Mono", monospace';
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(n.name, n.x, n.y + n.radius + 6);
    });

    ctx.restore();

    simulatePhysics();
    requestAnimationFrame(renderGraph);
  }

  // Mouse & interaction events
  function screenToWorld(sx, sy) {
    return {
      x: (sx - panX) / scale,
      y: (sy - panY) / scale,
    };
  }

  canvas.addEventListener('mousedown', (e) => {
    const rect = canvas.getBoundingClientRect();
    const mousePos = screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;

    // Check hit node
    const hit = nodes.find((n) => {
      const dx = n.x - mousePos.x;
      const dy = n.y - mousePos.y;
      return Math.sqrt(dx * dx + dy * dy) <= n.radius + 4;
    });

    if (hit) {
      dragNode = hit;
      showNodeInspector(hit);
    } else {
      isDragging = true;
    }
  });

  window.addEventListener('mousemove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const mousePos = screenToWorld(e.clientX - rect.left, e.clientY - rect.top);

    if (dragNode) {
      dragNode.x = mousePos.x;
      dragNode.y = mousePos.y;
    } else if (isDragging) {
      panX += e.clientX - lastMouseX;
      panY += e.clientY - lastMouseY;
      lastMouseX = e.clientX;
      lastMouseY = e.clientY;
    } else {
      // Check hover
      hoveredNode =
        nodes.find((n) => {
          const dx = n.x - mousePos.x;
          const dy = n.y - mousePos.y;
          return Math.sqrt(dx * dx + dy * dy) <= n.radius + 4;
        }) || null;
    }
  });

  window.addEventListener('mouseup', () => {
    isDragging = false;
    dragNode = null;
  });

  /** Zoom about the canvas centre, within the range the canvas draws legibly. */
  function zoomBy(factor) {
    // biome-ignore lint/plugin: the zoom range of the canvas, not a cap on any result
    scale = Math.min(Math.max(scale * factor, 0.4), 3.0);
  }

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomBy(e.deltaY < 0 ? 1.1 : 0.9);
  });

  document.getElementById('btnZoomIn')?.addEventListener('click', () => zoomBy(1.2));
  document.getElementById('btnZoomOut')?.addEventListener('click', () => zoomBy(1 / 1.2));
  // Reset: lay the last graph out afresh (node positions, pan and zoom), as when it was loaded.
  document.getElementById('btnResetView')?.addEventListener('click', () => {
    if (lastGraph) buildGraphStructure(lastGraph.data, lastGraph.name);
    else {
      scale = 1;
      panX = width / 2;
      panY = height / 2;
    }
  });

  // Node Inspector Modal
  function showNodeInspector(node) {
    activeNodeData = node;
    if (inspectorTitle) inspectorTitle.textContent = node.name;
    if (inspectorKind) inspectorKind.textContent = (node.kind || 'symbol').toUpperCase();
    if (inspectorPath) inspectorPath.textContent = node.path || 'Workspace symbol';
    if (inspectorCallersCount)
      inspectorCallersCount.textContent = node.callersCount || (node.type === 'caller' ? '1' : '0');
    if (inspectorCalleesCount)
      inspectorCalleesCount.textContent = node.calleesCount || (node.type === 'callee' ? '1' : '0');

    if (inspector) inspector.classList.add('open');
  }

  if (btnInspectorClose) {
    btnInspectorClose.addEventListener('click', () => {
      if (inspector) inspector.classList.remove('open');
    });
  }

  if (btnRefocusGraph) {
    btnRefocusGraph.addEventListener('click', () => {
      if (activeNodeData?.name) {
        loadSymbolGraph(activeNodeData.name);
        if (inspector) inspector.classList.remove('open');
      }
    });
  }

  // Symbol Input autocomplete & submit
  if (symbolInput) {
    symbolInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const val = symbolInput.value.trim();
        if (val) loadSymbolGraph(val);
      }
    });
  }

  // Global navigator bridge
  window.navigateToGraphSymbol = (symName) => {
    const navBtn = document.querySelector('[data-view="graph"]');
    if (navBtn) navBtn.click();
    // From the repomap or routes tab: the graph is drawn on the call graph tab.
    switchGraphSubView('callgraph');
    loadSymbolGraph(symName);
  };

  // Sub-Navigation between Call Graph, Repomap, and Routes
  function switchGraphSubView(view) {
    if (btnSubCallGraph) btnSubCallGraph.classList.toggle('active', view === 'callgraph');
    if (btnSubRepomap) btnSubRepomap.classList.toggle('active', view === 'repomap');
    if (btnSubRoutes) btnSubRoutes.classList.toggle('active', view === 'routes');

    if (viewCallGraph) viewCallGraph.style.display = view === 'callgraph' ? 'block' : 'none';
    if (viewRepomap) viewRepomap.style.display = view === 'repomap' ? 'block' : 'none';
    if (viewRoutes) viewRoutes.style.display = view === 'routes' ? 'block' : 'none';

    if (view === 'repomap') loadRepomap();
    if (view === 'routes') loadRoutes();
  }

  if (btnSubCallGraph)
    btnSubCallGraph.addEventListener('click', () => switchGraphSubView('callgraph'));
  if (btnSubRepomap) btnSubRepomap.addEventListener('click', () => switchGraphSubView('repomap'));
  if (btnSubRoutes) btnSubRoutes.addEventListener('click', () => switchGraphSubView('routes'));
  document.getElementById('repomapBudgetSelect')?.addEventListener('change', () => loadRepomap());

  // Render Repomap
  async function loadRepomap() {
    if (!repomapTree) return;
    repomapTree.innerHTML =
      '<div style="padding:2rem;text-align:center;color:var(--text-secondary);">Calculating PageRank weights...</div>';

    let repomap;
    try {
      const budget = document.getElementById('repomapBudgetSelect')?.value;
      const resp = await api.getRepoMap(budget);
      const panel = stateOf(resp);
      if (panel) {
        showStatePanel(repomapTree, panel);
        return;
      }
      repomap = resp.repomap;
    } catch (err) {
      showStatePanel(repomapTree, unreachable(err));
      return;
    }

    const files = repomap?.files || [];
    if (files.length === 0) {
      showStatePanel(repomapTree, { state: 'empty', error: 'no files ranked in this scope' });
      return;
    }
    // `score` is the file's PageRank: a share of the whole graph, so small numbers. The bar shows
    // it against the top file, the label the score itself.
    const top = Math.max(...files.map((file) => Number(file.score) || 0)) || 1;
    const used = repomap.budget;
    const summary = used
      ? `<div class="repomap-summary">${escapeHtml(used.shownFiles)} of ${escapeHtml(repomap.totalFiles)} files, ${escapeHtml(used.used)} of ${escapeHtml(used.tokens)} tokens${used.omittedFiles ? `; ${escapeHtml(used.omittedFiles)} file(s) did not fit` : ''}</div>`
      : '';
    repomapTree.innerHTML =
      summary +
      files
        .map((file) => {
          const score = Number(file.score) || 0;
          const width = `${((score / top) * 100).toFixed(1)}%`;
          const safePath = escapeHtml(file.path);
          const label = `score ${score.toFixed(3)} · ${file.importers ?? 0} importer${file.importers === 1 ? '' : 's'}`;
          return `
        <div class="repomap-file-card">
          <div class="repomap-file-header">
            <span class="repomap-file-path">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                <polyline points="14 2 14 8 20 8"></polyline>
              </svg>
              ${safePath}
            </span>
            <div class="symbol-rank-meter">
              <span style="font-size:0.75rem;font-family:var(--font-mono);color:var(--text-secondary);" title="PageRank over imports and calls; the bar is relative to the top file">${escapeHtml(label)}</span>
              <div class="rank-bar-bg"><div class="rank-bar-fill" style="width:${width}"></div></div>
            </div>
          </div>
          <div class="repomap-symbols-list">
            ${(file.symbols ?? [])
              .map(
                (sym) => `
              <div class="repomap-symbol-item">
                <div class="symbol-left">
                  <span class="symbol-kind-tag">${escapeHtml(sym.kind)}</span>
                  <a href="javascript:void(0)" class="symbol-name-text" data-symbol="${escapeHtml(sym.name)}">${escapeHtml(sym.name)}</a>
                </div>
                <div style="font-size:0.75rem;font-family:var(--font-mono);color:var(--text-tertiary);">
                  ${escapeHtml(sym.callers ?? 0)} caller${sym.callers === 1 ? '' : 's'}
                </div>
              </div>
            `,
              )
              .join('')}
          </div>
        </div>
      `;
        })
        .join('');

    repomapTree.querySelectorAll('.symbol-name-text').forEach((el) => {
      el.addEventListener('click', () => {
        const sym = el.getAttribute('data-symbol');
        if (sym && window.navigateToGraphSymbol) {
          window.navigateToGraphSymbol(sym);
        }
      });
    });
  }

  // Render Routes
  /** The routes last loaded, which the filter box narrows. */
  let routesLoaded = [];

  function renderRoutesList(list) {
    if (list.length === 0) {
      routesTableBody.innerHTML = `<tr><td colspan="5">${statePanelHtml(
        { state: 'empty', error: routesLoaded.length ? 'no route matches the filter' : '' },
        routesLoaded.length ? undefined : 'No routes were found in this project',
      )}</td></tr>`;
      return;
    }
    routesTableBody.innerHTML = list
      .map((r) => {
        const safeMethod = escapeHtml(r.method);
        const mClass = `m-${safeMethod.toLowerCase()}`;
        return `
        <tr>
          <td><span class="method-pill ${mClass}">${safeMethod}</span></td>
          <td><span class="route-pattern">${escapeHtml(r.route)}</span></td>
          <td><span class="route-handler">${escapeHtml(r.handler)}</span></td>
          <td style="color:var(--text-secondary);">${escapeHtml(`${r.path}:${r.line}`)}</td>
          <td><span class="badge badge-indigo">${escapeHtml(r.framework)}</span></td>
        </tr>
      `;
      })
      .join('');
  }

  if (routesSearchInput) {
    routesSearchInput.addEventListener('input', (e) => {
      const q = e.target.value.toLowerCase();
      renderRoutesList(
        routesLoaded.filter(
          (r) => r.route.toLowerCase().includes(q) || r.handler.toLowerCase().includes(q),
        ),
      );
    });
  }

  async function loadRoutes() {
    if (!routesTableBody) return;
    let panel;
    try {
      const resp = await api.getRoutes();
      panel = stateOf(resp);
      if (!panel) routesLoaded = resp.routes ?? [];
    } catch (err) {
      panel = unreachable(err);
    }
    if (panel) {
      routesLoaded = [];
      routesTableBody.innerHTML = `<tr><td colspan="5">${statePanelHtml(panel)}</td></tr>`;
      return;
    }
    renderRoutesList(routesLoaded);
  }

  /** No graph to draw: say why, in the panel over the canvas. */
  function showGraphPanel(panel, title) {
    nodes = [];
    links = [];
    activeNodeData = null;
    const note = document.getElementById('graphMessage');
    if (note) {
      showStatePanel(note, panel, title);
      note.hidden = false;
    }
  }

  // Initial load: an invitation when the index answers, else why it does not.
  api
    .getStatus()
    .then((resp) => {
      const panel = stateOf(resp);
      if (panel) showGraphPanel(panel);
      else
        showGraphPanel(
          { state: 'invalid', error: '' },
          'Enter a symbol to see its callers and callees.',
        );
    })
    .catch((err) => showGraphPanel(unreachable(err)));
  renderGraph();
}
