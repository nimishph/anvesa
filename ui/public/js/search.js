/**
 * ANVESA UI — Search Studio Controller
 */

import { showStatePanel, stateOf, unreachable } from './state-panel.js';

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const HL_TOKEN =
  /(\/\/.*$)|("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|`(?:[^`\\]|\\.)*`?)|\b(export|import|from|async|function|const|let|var|return|await|interface|type|class|def|fn|pub|public|private|protected|static|new|if|else|for|while)\b|([A-Za-z_$][\w$]*)(?=\s*\()/g;

/**
 * One line of code as highlighted HTML. A single pass over the raw text: every piece is escaped
 * exactly once and wrapped at most once, so a later rule never matches markup an earlier one added
 * (#48: `"hl-keyword">export` showed as text).
 */
export function highlightLine(line) {
  let out = '';
  let last = 0;
  for (const match of String(line).matchAll(HL_TOKEN)) {
    out += escapeHtml(line.slice(last, match.index));
    const [text, comment, string, keyword] = match;
    const kind = comment ? 'hl-comment' : string ? 'hl-string' : keyword ? 'hl-keyword' : 'hl-fn';
    out += `<span class="${kind}">${escapeHtml(text)}</span>`;
    last = match.index + text.length;
  }
  return out + escapeHtml(line.slice(last));
}

function detectLanguage(path, cardLang) {
  if (cardLang && typeof cardLang === 'string') return cardLang;
  if (!path) return 'Text';
  const ext = path.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'ts':
    case 'tsx':
    case 'mts':
    case 'cts':
      return 'TypeScript';
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return 'JavaScript';
    case 'rs':
      return 'Rust';
    case 'py':
      return 'Python';
    case 'go':
      return 'Go';
    case 'json':
      return 'JSON';
    case 'md':
      return 'Markdown';
    case 'html':
      return 'HTML';
    case 'css':
      return 'CSS';
    default:
      return ext ? ext.toUpperCase() : 'Text';
  }
}

function extractDocSummary(text) {
  if (!text) return '';
  const match = text.match(/\/\*\*[\s\S]*?\*\//);
  if (match) {
    const cleaned = match[0]
      .replace(/^\/\*\*|\*\/$/g, '')
      .replace(/^\s*\* ?/gm, '')
      .trim();
    return cleaned.split('\n')[0]?.trim() || '';
  }
  const lineComment = text.match(/^\s*\/\/\s*(.+)$/m);
  if (lineComment) return lineComment[1]?.trim() || '';
  return '';
}

function normalizeHit(hit) {
  const name = hit.title || hit.name || 'unnamed';
  const lineStr =
    hit.lines ||
    (hit.line !== undefined
      ? hit.endLine !== undefined
        ? `${hit.line}-${hit.endLine}`
        : `${hit.line}`
      : '');
  const container = hit.container || hit.card?.attrs?.container || '';
  const docSummary = hit.docSummary || extractDocSummary(hit.card?.text) || '';
  const code = hit.code || hit.card?.text || '// No preview available';
  const lanes = hit.foundBy
    ? hit.foundBy.map((c) => `${c.lane}#${c.rank}`)
    : hit.lanes || ['dense:symbols'];
  const language = hit.language || detectLanguage(hit.path, hit.card?.attrs?.lang);

  return {
    name,
    container,
    path: hit.path || '',
    lines: lineStr,
    docSummary,
    code,
    lanes,
    language,
    score: hit.score,
    bestScore: hit.bestScore,
  };
}

export function initSearchStudio(_state, api) {
  const searchInput = document.getElementById('searchQueryInput');
  const searchModeSelect = document.getElementById('searchModeSelect');
  const weightCode = document.getElementById('weightCode');
  const weightDocs = document.getElementById('weightDocs');
  const weightWql = document.getElementById('weightWql');
  const valWeightCode = document.getElementById('valWeightCode');
  const valWeightDocs = document.getElementById('valWeightDocs');
  const valWeightWql = document.getElementById('valWeightWql');
  const filterScope = document.getElementById('filterScope');
  const filterWql = document.getElementById('filterWql');
  const resultsContainer = document.getElementById('searchResultsContainer');
  const resultsMetaText = document.getElementById('resultsMetaText');
  const cliPreviewOutput = document.getElementById('cliPreviewOutput');

  let debounceTimer = null;

  // Sliders value display
  if (weightCode && valWeightCode) {
    weightCode.addEventListener('input', (e) => {
      valWeightCode.textContent = Number(e.target.value).toFixed(1);
      updateCliCommand();
      triggerSearch();
    });
  }
  if (weightDocs && valWeightDocs) {
    weightDocs.addEventListener('input', (e) => {
      valWeightDocs.textContent = Number(e.target.value).toFixed(1);
      updateCliCommand();
      triggerSearch();
    });
  }
  if (weightWql && valWeightWql) {
    weightWql.addEventListener('input', (e) => {
      valWeightWql.textContent = Number(e.target.value).toFixed(1);
      updateCliCommand();
      triggerSearch();
    });
  }

  // Filter & Search input handlers
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        triggerSearch();
        updateCliCommand();
      }, 250);
    });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        clearTimeout(debounceTimer);
        triggerSearch();
      }
    });
  }

  if (filterScope) {
    filterScope.addEventListener('input', () => {
      updateCliCommand();
      triggerSearch();
    });
  }
  if (filterWql) {
    filterWql.addEventListener('input', () => {
      updateCliCommand();
      triggerSearch();
    });
  }
  if (searchModeSelect) {
    searchModeSelect.addEventListener('change', () => {
      updateCliCommand();
      triggerSearch();
    });
  }

  // Chips click handlers
  document.querySelectorAll('.query-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const q = chip.getAttribute('data-query') || chip.textContent.trim();
      if (searchInput) {
        searchInput.value = q;
        searchInput.focus();
        triggerSearch();
        updateCliCommand();
      }
    });
  });

  // CLI Command generation
  function updateCliCommand() {
    const q = searchInput?.value.trim() || 'query';
    const mode = searchModeSelect?.value || 'fused';
    const wDocs = weightDocs?.value;
    const scope = filterScope?.value.trim();
    const wql = filterWql?.value.trim();

    let cmd = `anvesa search "${q}"`;
    if (mode === 'semantic') cmd += ' --no-wql';
    if (mode === 'structural' && !wql) cmd = `anvesa query "${q}"`;
    if (wDocs && Number(wDocs) !== 1.0) cmd += ` --weight docs=${Number(wDocs).toFixed(1)}`;
    if (scope) cmd += ` --scope "${scope}"`;
    if (wql) cmd += ` --wql "${wql}"`;

    if (cliPreviewOutput) {
      cliPreviewOutput.textContent = cmd;
    }
  }

  async function triggerSearch() {
    const query = searchInput?.value.trim() || '';
    if (!query) {
      renderDefaultResults();
      return;
    }

    if (resultsMetaText) {
      resultsMetaText.textContent = `Searching "${query}"...`;
    }

    // The sliders weigh the retriever's lanes: `symbols` (code), `docs`, and `structural` (WQL).
    // The mode leaves lanes out: semantic drops the structural lane, structural the dense ones.
    const mode = searchModeSelect?.value || 'fused';
    const weights = {
      symbols: mode === 'structural' ? 0 : Number(weightCode?.value || 1.0),
      docs: mode === 'structural' ? 0 : Number(weightDocs?.value || 0.8),
      structural: mode === 'semantic' ? 0 : Number(weightWql?.value || 1.0),
    };
    const payload = {
      query,
      wql: filterWql?.value.trim() || undefined,
      scope: filterScope?.value.trim() || undefined,
      weights,
    };

    const startTime = performance.now();
    try {
      const resp = await api.search(payload);
      const elapsed = (performance.now() - startTime).toFixed(1);
      const items = resp?.result?.items || resp?.result?.hits;
      if (!resp?.success || !Array.isArray(items)) {
        renderState(stateOf(resp) ?? { state: 'error', error: 'the search gave no results list' });
        return;
      }
      if (items.length === 0 && mode !== 'structural' && !query.startsWith('/')) {
        // Nothing by meaning: if the index holds no embeddings at all, that is why. Say so, and
        // look the words up by name instead, structurally.
        if (await hasNoEmbeddings()) return searchByName(query, payload, startTime);
      }
      renderResults(items, elapsed);
    } catch (err) {
      renderState(unreachable(err));
    }
  }

  /** Whether no channel of this index holds an embedded card (it was indexed with --no-embed). */
  async function hasNoEmbeddings() {
    try {
      const resp = await api.getStatus();
      const channels = resp?.status?.channels ?? [];
      return channels.length > 0 && channels.every((channel) => !channel.cards);
    } catch {
      return false;
    }
  }

  /** A name match in WQL for each word of a plain query, case-insensitive. */
  function nameQueryOf(query) {
    const words = query.split(/[^A-Za-z0-9_$#]+/).filter((word) => word.length >= 2);
    if (words.length === 0) return undefined;
    const pattern = words
      .map((word) =>
        [...word]
          .map((ch) =>
            /[A-Za-z]/.test(ch)
              ? `[${ch.toLowerCase()}${ch.toUpperCase()}]`
              : ch.replace(/[$#]/g, (c) => `\\${c}`),
          )
          .join(''),
      )
      .join('|');
    return `//*[@name~="${pattern}"]`;
  }

  async function searchByName(query, payload, startTime) {
    const wql = nameQueryOf(query);
    if (!wql) {
      renderState({ state: 'no-embeddings', error: '' });
      return;
    }
    const resp = await api.search({ ...payload, query: wql, weights: { structural: 1 } });
    const items = resp?.result?.items || resp?.result?.hits;
    if (!resp?.success || !Array.isArray(items)) {
      renderState(
        stateOf(resp) ?? { state: 'error', error: 'the name lookup gave no results list' },
      );
      return;
    }
    const elapsed = (performance.now() - startTime).toFixed(1);
    renderResults(items, elapsed);
    if (resultsMetaText) {
      resultsMetaText.innerHTML = `<span class="badge badge-amber">No embeddings</span> This index was built without embeddings, so plain-language search has nothing to compare. Showing <strong>${items.length}</strong> name match${items.length === 1 ? '' : 'es'} for <code>${escapeHtml(wql)}</code> instead. Index with a model for search by meaning.`;
    }
  }

  /** No answer to draw: say which state the project is in, and what to do about it. */
  function renderState(panel) {
    if (resultsMetaText) resultsMetaText.textContent = '';
    showStatePanel(resultsContainer, panel);
  }

  /** Before the first search: an invitation when the index answers, else why it does not. */
  async function renderDefaultResults() {
    let resp;
    try {
      resp = await api.getStatus();
    } catch (err) {
      renderState(unreachable(err));
      return;
    }
    const panel = stateOf(resp);
    if (panel) {
      renderState(panel);
      return;
    }
    if (resultsMetaText) {
      resultsMetaText.innerHTML = '<span class="badge badge-emerald">Live Index</span>';
    }
    if (resultsContainer) {
      resultsContainer.innerHTML = `
        <div class="state-container">
          <div class="state-title">Search this project</div>
          <div class="state-desc">Ask in plain language, or write WQL such as //function[@name~="auth"].</div>
        </div>
      `;
    }
  }

  function renderResults(rawHits, elapsedMs) {
    if (!resultsContainer) return;

    const hits = (rawHits || []).map(normalizeHit);

    if (resultsMetaText) {
      resultsMetaText.innerHTML = `Found <strong>${hits.length}</strong> results in <strong>${escapeHtml(elapsedMs)}ms</strong> · Reciprocal Rank Fusion <span class="badge badge-emerald" style="margin-left:8px;">Live Index</span>`;
    }

    if (hits.length === 0) {
      resultsContainer.innerHTML = `
        <div class="state-container">
          <svg class="state-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
            <circle cx="11" cy="11" r="8"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
          <div class="state-title">No matching symbols found</div>
          <div class="state-desc">Try loosening search keywords, removing path scope filters, or switching to fused semantic mode.</div>
        </div>
      `;
      return;
    }

    resultsContainer.innerHTML = hits
      .map((hit, index) => {
        const bestScorePct =
          hit.bestScore !== undefined && hit.bestScore !== null
            ? `${(hit.bestScore * 100).toFixed(1)}%`
            : 'N/A';
        const rrfScore =
          hit.score !== undefined && hit.score !== null ? Number(hit.score).toFixed(3) : '—';
        const lanesBadges = (hit.lanes || [])
          .map((lane) => {
            const safeLane = escapeHtml(lane);
            if (lane.includes('wql') || lane.includes('structural'))
              return `<span class="badge badge-cyan">${safeLane}</span>`;
            if (lane.includes('docs')) return `<span class="badge badge-purple">${safeLane}</span>`;
            return `<span class="badge badge-indigo">${safeLane}</span>`;
          })
          .join(' ');

        const formattedCode = syntaxHighlight(hit.code || '// No preview available');
        const safeName = escapeHtml(hit.name);
        const safeContainer = escapeHtml(hit.container);
        const safePath = escapeHtml(hit.path);
        const safeLines = escapeHtml(hit.lines);
        const safeDocSummary = escapeHtml(hit.docSummary);
        const safeLanguage = escapeHtml(hit.language || 'Text');
        const locString = safeLines ? `${safePath}:${safeLines}` : safePath;
        const displayName = safeContainer ? `${safeContainer}.${safeName}` : safeName;

        return `
        <div class="result-card" data-symbol="${safeName}" data-path="${safePath}">
          <div class="result-header">
            <div class="result-title-group">
              <span class="result-rank-num">#${index + 1}</span>
              <a href="javascript:void(0)" class="result-location" title="${locString}">
                <span class="result-symbol-name">${displayName}</span>
                <span style="opacity:0.6;font-weight:400;">(${locString})</span>
              </a>
            </div>
            <div class="result-badges-group">
              ${lanesBadges}
              <span class="badge badge-emerald" title="Reciprocal Rank Fusion score">RRF: ${escapeHtml(rrfScore)}</span>
              <span class="badge badge-indigo" title="Cosine similarity">Similarity: ${escapeHtml(bestScorePct)}</span>
            </div>
          </div>
          <div class="result-body">
            ${safeDocSummary ? `<div class="result-docstring">${safeDocSummary}</div>` : ''}
            <div class="code-fence-wrapper">
              <div class="code-fence-header">
                <span class="fence-security-tag">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                    <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
                  </svg>
                  UNTRUSTED RETRIEVAL FENCE
                </span>
                <span>Language: ${safeLanguage}</span>
              </div>
              <pre class="code-pre"><code>${formattedCode}</code></pre>
            </div>
          </div>
          <div class="result-footer">
            <div class="result-footer-left">
              <button class="btn-card-action btn-inspect-graph" data-symbol="${safeName}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <circle cx="18" cy="5" r="3"></circle>
                  <circle cx="6" cy="12" r="3"></circle>
                  <circle cx="18" cy="19" r="3"></circle>
                  <line x1="8.59" y1="13.51" x2="15.42" y2="17.49"></line>
                  <line x1="15.41" y1="6.51" x2="8.59" y2="10.49"></line>
                </svg>
                Explore in Code Graph
              </button>
              <button class="btn-card-action btn-copy-loc" data-loc="${locString}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                </svg>
                Copy Location
              </button>
            </div>
            <button class="btn-card-action btn-copy-cmd" data-name="${safeName}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="4 17 10 11 4 5"></polyline>
                <line x1="12" y1="19" x2="20" y2="19"></line>
              </svg>
              anvesa callers "${safeName}"
            </button>
          </div>
        </div>
      `;
      })
      .join('');

    // Attach card event listeners
    resultsContainer.querySelectorAll('.btn-inspect-graph').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sym = btn.getAttribute('data-symbol');
        if (sym && window.navigateToGraphSymbol) {
          window.navigateToGraphSymbol(sym);
        }
      });
    });

    resultsContainer.querySelectorAll('.btn-copy-loc').forEach((btn) => {
      btn.addEventListener('click', () => {
        const loc = btn.getAttribute('data-loc');
        if (loc) {
          navigator.clipboard.writeText(loc);
          const orig = btn.innerHTML;
          btn.innerHTML = '✓ Copied!';
          setTimeout(() => {
            btn.innerHTML = orig;
          }, 1500);
        }
      });
    });

    resultsContainer.querySelectorAll('.btn-copy-cmd').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sym = btn.getAttribute('data-name');
        if (sym) {
          const cmd = `anvesa callers "${sym}"`;
          navigator.clipboard.writeText(cmd);
          const orig = btn.innerHTML;
          btn.innerHTML = '✓ Copied Command!';
          setTimeout(() => {
            btn.innerHTML = orig;
          }, 1500);
        }
      });
    });
  }

  function syntaxHighlight(code) {
    return String(code)
      .split('\n')
      .map(
        (line, idx) =>
          `<div class="code-line"><span class="line-number">${idx + 1}</span><span class="line-content">${highlightLine(line)}</span></div>`,
      )
      .join('');
  }

  // Expose search parameter applicator for URL routing & agent triggers
  window.applySearchParameters = (params) => {
    if (!params) return;
    if (params.query !== undefined && searchInput) {
      searchInput.value = params.query;
    }
    if (params.mode !== undefined && searchModeSelect) {
      searchModeSelect.value = params.mode;
    }
    if (params.wql !== undefined && filterWql) {
      filterWql.value = params.wql;
    }
    if (params.scope !== undefined && filterScope) {
      filterScope.value = params.scope;
    }
    if (params.weightCode !== undefined && weightCode && valWeightCode) {
      weightCode.value = params.weightCode;
      valWeightCode.textContent = Number(params.weightCode).toFixed(1);
    }
    if (params.weightDocs !== undefined && weightDocs && valWeightDocs) {
      weightDocs.value = params.weightDocs;
      valWeightDocs.textContent = Number(params.weightDocs).toFixed(1);
    }
    if (params.weightWql !== undefined && weightWql && valWeightWql) {
      weightWql.value = params.weightWql;
      valWeightWql.textContent = Number(params.weightWql).toFixed(1);
    }
    updateCliCommand();
    triggerSearch();
  };

  // Initial load
  updateCliCommand();
  renderDefaultResults();
}
