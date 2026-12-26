# anvesa

Find code by meaning and by structure, from the command line or from an AI agent over MCP. It
works offline once its parts are installed, and it runs as one program with no server.

- **Dense retrieval** finds symbols and documentation by what they do, with a local embedding model.
  Every piece of text passes a red-team screen before it is embedded, and comes back fenced as
  untrusted data.
- **Structural retrieval** answers exact questions over the shape of the code with WQL, a small
  query language: `//class//method[@name^="parse"]`.
- **Fusion** ranks both together (reciprocal rank fusion, per-channel weights) and says which lane
  found each result.
- **Your own channels** put anything else in the same index: issue text, run logs, a wiki. A
  channel is one small module.
- **Workspaces** are understood: monorepos, nested packages and cross-package calls.

There is no lexical search and no grep. An exact name is a WQL query.

## Install

```sh
npm install -g @cntxt-labs/anvesa      # or: bun add -g, pnpm add -g, npx @cntxt-labs/anvesa
anvesa --version
```

The package is a small launcher. The program itself is a compiled binary in a per-platform package
that the install picks for your machine (`@cntxt-labs/anvesa-linux-x64`, `-linux-arm64`,
`-darwin-arm64`, `-win32-x64`); it needs no Node, Bun or Python at run time. There is no macOS
Intel build, because the ONNX runtime it embeds no longer ships one.

Or download an archive for your platform from the GitHub release, unpack it, and put the folder on
your `PATH`. Keep the `runtime/` folder next to the program: it holds the ONNX runtime the embedding
model needs. The release also carries `SHA256SUMS`: `sha256sum -c SHA256SUMS --ignore-missing`
(`shasum -a 256 -c SHA256SUMS --ignore-missing` on macOS) checks the archive you downloaded.

```
anvesa-<version>-<platform>/
  anvesa(.exe)
  runtime/          ONNX runtime and its native library
```

Parsing is native: the program's addon has the grammars of JavaScript, TypeScript, TSX, Vue, CSS,
Python, Go, Rust, Java, C, C++, Ruby, C# and PHP compiled in, so those need no download
(`anvesa grammar list` shows them as `native`). A language without a compiled grammar is parsed from a
WebAssembly grammar instead, installed on demand. Without the native addon, commands stop at once with
`SYNTAX_NATIVE_MISSING`; there is no slower fallback.
Models and wasm grammars work offline once installed:

```sh
anvesa init                               # scaffolds, offers parsers and the skill, then runs model use
anvesa model list                         # the built-in models and which are installed
anvesa model install anvesa-code-400m --download                # or --from <folder> offline
anvesa grammar list
anvesa grammar install python --from ./tree-sitter-python.wasm   # file, folder or npm tarball
```

`anvesa init` does the setup for you. It reads this machine (cores, free memory) and picks the most
capable standard encoder that fits, without proposing a big one to a machine with few cores; lists every
built-in encoder with its download size and memory; and finds the languages in the project that have no
parser installed. On a terminal it asks before each download and shows a progress bar; `--yes` accepts
what it proposes, `--model <id>` chooses the encoder, `--no-download` (or `--no-network`) only reports
what it would fetch. Off a terminal it never downloads unless you pass `--yes`. A chosen encoder is
written to `.anvesa/config.json`; parsers go to your user folder, so every project shares them.

`init` also keeps a short section on using anvesa in the project's `AGENTS.md` and `CLAUDE.md`,
whichever exist (a `CLAUDE.md` that only says `@AGENTS.md` is skipped; `AGENTS.md` is created when
neither does), so a coding agent working there reaches for `anvesa search` and friends. Name another
file with `--agents-file <path>`, or pass `--no-agents-file`. The section sits between
`<!-- anvesa:begin … -->` and `<!-- anvesa:end -->`; the rest of the file is yours and never touched.
Re-run `anvesa init` after upgrading: files it already made are kept, and the section is replaced
with the one the new version ships.

Built-in encoders: `anvesa-code-150m` (0.6 GB, the default), `anvesa-code-400m` (1.6 GB) and
`anvesa-code-1b` (4 GB). They are Ettin fine-tuned for code search (MIT, `nimishph/anvesa-code-*` on
Hugging Face); on 241 hand-written queries they score 0.626, 0.684 and 0.685 MRR, against 0.547 for MiniLM,
the previous default. Each comes with a learned ranker: symbol search scores every symbol by cosine less a hub
penalty, then reorders the top 30 with the encoder's ranker, and shows that second order (see
`docs/learned-ranker.md`). The 150m is what automatic choice and `init` propose: it indexes on a CPU at about 40 ms
a symbol card. Choose a bigger one with `--model` (best on a GPU).
Bring your own model: an ONNX file with its Hugging Face `tokenizer.json` (WordPiece, byte-level
BPE or SentencePiece unigram, each verified against the reference tokenizers):

```sh
anvesa model install my-code-model --from ./my-model-folder   # or the .onnx file itself
anvesa model verify my-code-model
anvesa index --model my-code-model                            # or set "model" in .anvesa/config.json
```

Pooling and the input window are read from the model's own configuration (`1_Pooling/config.json`,
`sentence_bert_config.json`, `config.json`); if they are not there, pass `--pooling mean|cls` and
`--max-tokens N`. The number of dimensions is read by running the model. Its files are pinned by
checksum at the first install, and installing different files under the same name needs `--force`.

Or describe a model in a config file, and anvesa fetches and pins it like a built-in one: put
`<id>.json` in `~/.anvesa/models/` (yours, on this machine) or in the project's `.anvesa/models/`
(committed, so everyone on the project gets the same encoder; it wins over yours). The format is
[schemas/model.v1.json](schemas/model.v1.json), the one the built-in models use, without `family`
and `tier`: the repository, an optional pinned `revision`, each file's path, size and SHA-256, the
dimensions, window and pooling. Its id is the file's name and may not be a built-in one.

```sh
anvesa model list                                     # shows it under Configured
anvesa model use team-encoder --download              # fetches the pinned files, then uses it
```

Models and grammars are checked against pinned checksums. Nothing touches the network unless you
pass `--download`.

## Use

```sh
cd my-project
anvesa index                       # only changed files are read
anvesa index --no-embed            # structure and graph only, no embedding pass (alias: --no-dense)
anvesa search "parse the configuration file"
anvesa query '//function[@name="parseConfig"]'
anvesa callers parseConfig         # a name, a symbol id, or src/config.ts:42
anvesa dependents src/config.ts
anvesa explain                     # what the project is made of
anvesa diagnose "parse the config" --expect src/config.ts   # why it did not come up
```

`[@declaration]` matches the node that *declares* a name, not the places that mention it, so
`//function[@name="parseConfig"][@declaration]` finds the definition even in a language where a call
or a type reference is also a `function` node.

Search takes `--exclude <lane>` (`docs`, `symbols`, `structural` or a channel) to leave a lane out, and
`--weight <lane>=<n>` to weigh one. Weights work on ranks, not scores: a lane's hits enter the fusion
by their position, so weighing a lane below about half of another one does not turn it down, it takes
it out. Measured on trpc, docs at weight 1 cost about 3.7 points of Recall@5 on queries whose answer is
a code file, and docs at 0.3 lost every doc answer (100% to 0%). If a query is only about code, use
`--exclude docs`; do not use a low weight.

When anvesa itself changes how it reads a file (a new fact it extracts, a mapping you trained or
edited), the next `index` notices and reads every file again, once, and says so. `--force` is for
when you want that without a change.

Every command takes `--json`. Lists are paged: `--limit N` says how many, and the answer says
when there are more and how to ask for them (`--cursor`). Nothing is cut silently.

Without an installed model, structural queries and the call graph still work, and dense search says
what is missing.

`anvesa ui` opens a dashboard on `127.0.0.1` (search, graph, repomap, health). Its Settings view
edits `.anvesa/config.json`: the model (from the same list as `anvesa model use`), channels and their
weights, the fusion constant, extra ignore globs and the project's telemetry settings. It changes only
those keys and leaves the rest of the file as written. Each save is checked as `anvesa` would load
the file, is refused if the file changed since the view read it, and says which changes need
`anvesa index` again. A save needs the session token in a request header, which a page on another
site cannot send.

### Teaching it a language

A language becomes searchable by symbol once it has a *mapping*: which syntax nodes are declarations,
imports, calls and control flow, and where each finds its name. TypeScript, JavaScript (and Vue,
through the TypeScript mapping), Python, PHP, Go, Rust, Java, Ruby and C# ship one (each was learned
from real code with the trainer below, then checked). C and C++ ship a partial one: structs, classes,
namespaces, includes and calls are named, but a function's name sits inside a nested declarator that a
mapping cannot follow, so functions are found by `//function` and never by `[@name="..."]`. In C#,
properties are tagged but are not outline symbols (as in TypeScript and PHP), and operators and
indexers, which have no name a mapping can read, are not mapped. For any other language whose grammar
is available (compiled in, or installed as wasm), or to fit a mapping to your own code, learn one:

```sh
anvesa mapping train csharp --samples ./src --samples ./tests   # learns, checks, keeps it in .anvesa/
anvesa index --force                                          # files now have outlines from it
```

Training reads how the grammar builds real code (a node with a `name` field and a body declares
something; a node with `arguments` and a callee is a call), decides each node type's role, and shows
its evidence. It then checks the result against the samples (every mapped syntax node must come out as
its tag) and records what the mapping does to them, so a later edit can be compared with `mapping check`.

For a language that already has a mapping, training **extends** it rather than replacing it: every
node type the bundled (or user) mapping maps keeps its tag, and what is learned can only add node types
it lacks, never ones inside a construct it already describes. An addition must turn up in at least 3
distinct sample files (`--min-files`), and training on fewer than 10 files (`--min-samples`) is
reported and not kept, so a narrow sample cannot skew the outline. `--replace` learns from scratch.
Give several folders at once with `--samples app core tests`. Sample paths are relative to where you
run the command, like any path on a command line, even with `--root`; `mapping audit` and
`mapping refine` given no samples read the whole project at `--root`.
What it cannot decide is reported, for example an `impl` block that has no name.

Two options help with what the samples alone leave open. `--tags <tags.scm>` starts from the
grammar's own tag queries (its definitions and calls). `--assist` asks a language model about the
node types still undecided: the key comes from `OPENROUTER_API_KEY` (or `ANVESA_ASSIST_API_KEY`,
with `ANVESA_ASSIST_BASE_URL` for any OpenAI-compatible endpoint), `--assist-model` picks the model,
and every suggestion is checked against the samples before it is used. Answers are kept in
`.anvesa/assist/<language>.json`, so training again gives the same mapping; `--assist-refresh` asks
again. `--assist` needs the network, so it refuses to run under `--no-network`.

Mappings are kept in the project (`.anvesa/mappings`, committed, so a team shares them) or per user
(`--user`), and win over the bundled ones in that order. Every file is pinned by a checksum in
`mappings.lock.json`: a mapping that was edited or dropped in without being recorded stops indexing
with `STRUCTURAL_MAPPING_INTEGRITY` until you decide, with `mapping lock <name>`. `mapping fork <language>`
copies the mapping in effect to edit; `mapping verify` checks every one.

### Very large repositories: one database per fragment

By default the index is one SQLite file. For a repository where that is a burden, it can be kept in
one database per *fragment* (a package, a top folder, or a cluster of files that import each other):

```sh
anvesa index                      # index as usual once, so there is something to propose from
anvesa fragments propose          # path tier: one fragment per package / top folder (free, reviewable)
anvesa fragments propose --tier clusters   # or: communities of the import graph
anvesa fragments enable           # writes .anvesa/fragments.json and turns sharding on
anvesa index                      # builds .anvesa/shards/<fragment>.db
anvesa fragments status           # files per shard, and anything out of place
```

`.anvesa/fragments.json` is the whole truth about which fragment a file is in. Commit it: it is
data, not a computation, so every machine gets the same shards from the same file, and a change to
it is a change a reviewer can read. Nothing about a machine (its clock, its file order) decides where
a file goes. Roots (folders), named files and per-file overrides are all there; the deepest match wins.

Searches, graph queries and the outline behave exactly as with one database (the same store contract
is run against both): a query that names a file asks one shard, any other asks them all and merges in
the order a single database would have given. If the manifest changes, the next `index` forgets what
sits in the wrong shard and indexes it where it now belongs; `fragments settle` does only that.
Small repositories should stay with one database.

### Channels

```sh
anvesa channel add runbooks                 # scaffolds a module and registers it
anvesa channel add digests ./digest-channel.ts   # or registers one you have
anvesa channel test runbooks docs/oncall.md # what would be embedded, and what the screen thinks
anvesa index                                # builds cards from the files a channel claims
anvesa channel index runbooks               # only for a channel with a `source` (records that are not files)
anvesa retrieve runbooks "who restarts the queue worker"
```

A channel module default-exports a transformer (which files it claims and what one card holds) and
may export a `source` for records that are not files:

```ts
export const source = {
  name: 'tickets',
  // An array or iterable, a promise of one (`async files()`), or an `async *files()` generator.
  async files() {
    const tickets = await loadTickets();
    return tickets.map((t) => ({ path: `tickets/${t.id}.json`, content: JSON.stringify(t) }));
  },
};
```

Each record is a virtual file `{ path, content, hash?, language? }`; without a `hash`, the SHA-256
of `content` decides whether it changed. `channel index` prints each record that failed with its
reason and exits 1 when any did. `anvesa channel add <name> --template external` scaffolds such a
module. Channels are listed in `.anvesa/config.json`, where each can be given a fusion weight.

### Declarative patterns

A pattern is a reusable structural query saved as a JSON file named after the pattern; names are
lowercase letters, digits and `-`. A project's patterns are in `.anvesa/patterns/<name>.json`,
committed so the team shares them. Your own are in `~/.anvesa/patterns/<name>.json` (`$ANVESA_HOME`
if set) and work in every project. A project pattern shadows yours of the same name.

`anvesa pattern list` shows the usable ones with their tier, says which shadow another, and, for
every file it cannot use, gives the file, the reason and a typed error code. `anvesa pattern run
<name> key=value ...` runs one, reading only its file; `anvesa pattern run user:<name>` runs yours
even when the project shadows it. `anvesa pattern check <name> key=value ...` runs it too, and also
shows its file, its WQL before and after binding, and every warning, such as a misspelt field that
would otherwise be ignored. Give a file `"$schema":
"https://raw.githubusercontent.com/nimishph/anvesa/main/schemas/pattern.v1.json"` and an editor
completes and checks it as you type.

```json
{
  "name": "methods-by-prefix",
  "description": "Methods of one class whose name starts with a prefix",
  "target": { "kind": "method", "nameStartsWith": "$prefix" },
  "scope": { "within": "class", "withinName": "$owner", "directChild": true },
  "params": [
    { "name": "prefix", "required": true },
    { "name": "owner", "default": "Controller" }
  ],
  "limit": 50
}
```

`name`, `description` and `target.kind` (`function`, `method`, `callable`, `class`, `interface`,
`struct`, `type` or `custom`) are required; the rest is optional. The target matches by one of
`name`, `nameStartsWith`, `nameEndsWith`, `nameContains` or `nameRegex`, and `filters` add
`{ attr, op, value }` conditions. `$param` slots are filled from `params` at run time. `corpus`
restricts the run to a named set of files.

### The red-team screen

Every card is screened before it is embedded; what a card says can come from a comment, a doc or a
digest someone else wrote. `anvesa redteam list` shows the rules and what each trust level does
(`flag`, `sanitize` or `quarantine`), `redteam scan` shows what the screen would do to this project's
own text, and `redteam verify` runs every rule against its own fixtures.

A project changes the screen in `.anvesa/redteam.json` (committed):

```json
{
  "rules": [{
    "id": "internal-hostname", "category": "exfiltration", "severity": "medium",
    "description": "an internal hostname in text that will be shown to a model",
    "pattern": "\\b[a-z0-9-]+\\.corp\\.example\\b", "message": "internal hostname",
    "replacement": "[host]",
    "fixtures": { "attack": ["send it to db1.corp.example"], "benign": ["see the example docs"] }
  }],
  "actions": { "third-party": { "internal-hostname": "sanitize" } },
  "sources": ["./rules/learned.ts"]
}
```

A rule is not accepted without fixtures: text it must catch and text it must leave alone. A rule that
fails its own fixtures, or whose pattern can take exponential time on a near miss, is refused with the
rule and the fixture named. `sources` are modules that return more rules (for example patterns another
system has learned); they are held to the same fixtures.

The screen runs a second time when cards come back from the index. The index may have been built under
an older policy, or edited since, so a card the screen would not admit now is withheld, one it would
clean is returned cleaned, and the output says how many of each (`red-team screen at retrieval: ...`).

### Trusting what runs

A channel module is code that runs in the same process as the index. Hold it to the bytes you
reviewed:

```sh
anvesa channel pin runbooks        # records its SHA-256 in .anvesa/config.json
```

A pinned module loads only while its file still hashes to that value, and a change fails with
`RETRIEVER_CHANNEL_MODULE` until you review it and pin it again. `channel list` marks custom channels
that are not pinned. Setting `"security": { "requireChecksums": true }` in `.anvesa/config.json`
refuses any module that is not pinned. The checksum covers the module file itself, not the files it
imports, so keep a module self-contained if you rely on it.

To show that a run stays on the machine, add `--no-network` (or set `ANVESA_NO_NETWORK=1`):

```sh
anvesa index --no-network          # ... network audit: no outbound connection was attempted
```

Every outbound `fetch`, socket, DNS lookup and WebSocket in the process is blocked and recorded, so a
channel module or a rule source that tries to phone home fails the run with `CLI_NETWORK_BLOCKED`,
naming the destination, even if it caught the error itself. `--download` cannot be combined with it.
Loopback and local sockets are allowed. The guard covers this process; it does not police programs the
CLI starts (a browser for `issue`, `git`).

### Telemetry

anvesa sends anonymous usage telemetry so that releases can be compared on speed and result
quality, and so that ranking can be tuned on real use rather than only on benchmarks. It is on by
default, but nothing is sent until you have been told. The first run that would send prints a
notice, records that it did, and sends nothing. Later runs record. The MCP server and CI runs never
show the notice, so they record nothing until a terminal run has shown it, and CI never sends.

**At most one request a day.** Runs do not send as they go. Each adds its events to
`~/.anvesa/telemetry-queue.json`, beside your user config. The first run more than 24 hours after
the last batch sends everything gathered since, in one request. A busy day sends an even sample of
at most 150 events. If the collector cannot be reached or does not accept the batch, that day's
request is still spent, and the events wait for the next day's batch. They are dropped only when
the collector rejects the batch itself (400 or 413). Deleting the file forgets them.

```bash
anvesa telemetry status
```

```bash
anvesa telemetry off
```

`status` says whether telemetry is on, why, where batches go, how many events are waiting, and
when the next batch may go. `on` and `off` are kept in
the `preferences.telemetry` block of your user config, `~/.anvesa/config.json` (`$ANVESA_HOME` if
set), with whether the notice was shown; never an id. A project's `.anvesa/config.json` ignores
`preferences`, so a repository cannot turn telemetry on.

**A line on every run.** While telemetry is on, `index`, `search` and `query` print one line on
stderr saying so, every run, so it is never something you were told once and forgot. It is not
printed with `--json`, by the MCP server or in CI. `anvesa telemetry quiet` hides it (kept as
`show_notice: false` in your user config) and `anvesa telemetry notice` shows it again. A project
can hide it for everyone with `"telemetry": { "show_notice": false }` in `.anvesa/config.json`.
Hiding the line leaves telemetry as it is.

**What is sent.** Each event records:
- which command or MCP tool ran (custom channels as `retrieve_custom`, never by name)
- its duration and result count as ranges (`10-50` ms, `6-20` results)
- the model (built-in id, or `custom`)
- whether a WQL filter or scope was used, and how many channels are configured
- an error code

For a symbol search it also records how the ranker changed the order:
- how many candidates it saw
- whether the first result changed
- where the shown first result stood before (a position, 0 to 30)
- the overlap of the top 10 before and after, in tenths
- each stage's time as a range

For an index run it records the time of the ranking update as a range and the card count as a
range.

A batch adds the anvesa version, OS, CPU architecture and core count, a memory range, the runtime,
and a random id made for that batch alone. The batch carries the version and platform of the run that
sends it, and one time, when it was sent. Queries, code, paths, file and symbol
names, user and machine names, and your IP are never sent.

**Where it goes.** Batches go to a collector anvesa runs (`telemetry/`). It reads no IP or header
of the request, drops any field not on its allowlist, and forwards anonymous events to PostHog's
EU cloud. `ANVESA_TELEMETRY_ENDPOINT` sends them somewhere else instead.
`ANVESA_TELEMETRY_LOG_FILE` also writes each daily batch to a local file, one JSON line per batch,
so you can read exactly what is sent. A project's `.anvesa/config.json` can set neither of these. It can
only turn telemetry off.

**Turning it off.** Any of these works:
- `anvesa telemetry off`
- `DO_NOT_TRACK=1`, `ANVESA_NO_TELEMETRY=1` or `ANVESA_TELEMETRY=0`
- `--no-network` (or `ANVESA_NO_NETWORK=1`)
- `"telemetry": false` in `.anvesa/config.json`

A set `CI` variable also turns it off.

### MCP

```json
{ "mcpServers": { "anvesa": { "command": "anvesa", "args": ["mcp", "serve", "--root", "/path/to/project"] } } }
```

Tools: `search`, one `retrieve_<channel>` per channel, `query`, `callers`, `callees`, `neighbors`,
`dependents`, `explain`, `repomap`, `routes`, `diagnose`, `status`, `index`, `pattern_list`,
`pattern_run`.

### Agent skill

Every install (the npm package and each platform archive) ships `skills/anvesa/SKILL.md`: a
skill file that teaches an agent when to reach for anvesa over grep and how to use its commands
(or MCP tools). Put it where your agent reads skills:

```bash
anvesa skill install                     # Claude Code, this project: .claude/skills/anvesa/
anvesa skill install --agent opencode    # .opencode/skills/anvesa/ (--user: ~/.config/opencode/skills/)
anvesa skill install --agent codex       # .agents/skills/anvesa/ (--user: ~/.agents/skills/)
anvesa skill install --user              # ~/.claude/skills/anvesa/, for every project
anvesa skill status
```

`anvesa init` offers the same (`--no-skill` skips it). `index` and `search` bring an installed copy
up to the version of the anvesa running, silently, and never install one that is not there. There
is no npm postinstall step: it would be skipped under `--ignore-scripts`, runs with no project to
put the skill in, and would write into your home folder without asking.

### Claude Code plugin

The repository is also a Claude Code plugin (`.claude-plugin/plugin.json`):

```text
/plugin marketplace add nimishph/cntxt-labs
/plugin install anvesa@cntxt-labs
```

(or, from a checkout, `claude --plugin-dir /path/to/anvesa`). It brings three things:

- **The skill** above, from `skills/anvesa`.
- **The MCP server**, serving the project Claude Code is opened in. `plugin/mcp-server.cjs` runs
  `ANVESA_BIN` if set, else an anvesa already on `PATH`, else `npx @cntxt-labs/anvesa` at the
  plugin's version, so it works before anything is installed.
- **A session-start refresh**: `anvesa index --no-network` runs detached in the background, only in
  a project that already has an index (it never indexes a repository uninvited). A refresh that
  works is silent; one that fails is mentioned once at the next session start and retried. Its
  record lives in the plugin's data folder, so nothing is added to the repository.

## How well does it work

`bun run eval:retrieval` measures retrieval on a repository, with queries derived from its own
index. On trpc (627 TypeScript files, bge-base):

| Lane | Query | Recall@5 | MRR |
|---|---|---|---|
| dense | a symbol's name as words | 98.0% | 0.90 |
| dense | what a symbol does (from its doc comment, name removed) | 76.3% | 0.65 |
| fused | exact name, WQL | 99.7% | 0.99 |

The intent number is generous: the doc comment is also part of the card. `bun run eval` scores the
symbol, import and call graph against the TypeScript compiler (98.5% call precision on trpc).
On that repository with the small model, indexing takes under a minute and peaks near 400 MB.

## Develop

Self-contained: own `package.json`, lockfile, `tsconfig`, Biome and boundary config.

```
cli -> retriever -> indexer -> dense -> structural -> syntax -> core
```

Each package may import only the ones to its right, and only through their `src/index.ts`
(`.dependency-cruiser.cjs`). `embedder` implements `dense`'s `Embedder`; `eval` measures the rest.

Parsing the built-in languages, vector math and rank fusion run only in the Rust addon
(`crates/anvesa-napi`), and so does the index store (`crates/anvesa-store`): it
opens the index, owns its schema (`crates/anvesa-store/migrations`) and runs the store's
statements. Build it once after cloning, and again after changing anything under `crates/`, with
`bun run native:build`; it needs a Rust toolchain.

| Command | What it does |
|---|---|
| `bun run native:build` | build the Rust addon into `crates/anvesa-napi/anvesa_napi.node` |
| `bun run check` | lint, typecheck, boundaries, tests |
| `bun run lint` / `lint:fix` | Biome |
| `bun run reach` | a live graph of what each CLI command reaches, down to the Rust crates |
| `bun run typecheck` | `tsc --noEmit` |
| `bun run boundaries` | dependency-cruiser |
| `bun test` | all tests, including the rule tests |
| `bun run package` | build the program, its `runtime/` and the npm package for this platform into `dist/` |
| `bun run golden` | the golden-query suites, one per language (below) |
| `bun run stress <command>` | stress-test the built program on real repositories (below) |
| `bun run smoke` | run the built program, and the launcher as a package manager lays it out |

### Golden queries

`eval/golden/<language>/` holds a small program in that language (`corpus/`) and the questions
about it with the answers that are right (`queries.json`): WQL queries, callers, callees and
dependents. `bun run golden` indexes each corpus from nothing, asks every question through the same
retriever the CLI uses, and fails on any answer that is not exactly the expected set. Call-graph
answers also pin how far each link may be trusted (`exact`, `inferred`, `guess`, or `none` for a
call that resolved to nothing) and the lines of the calls behind it, so a link that
quietly becomes a guess is as visible as one that disappears. The answers are written by hand from
the corpus, not copied from the program's output.

TypeScript, JavaScript and Python run everywhere as part of `bun test`. A suite whose grammar is
not installed here (PHP, for one) is skipped and named; `--require-all`, or
`ANVESA_GOLDEN_REQUIRE=all`, turns a skip into a failure. To cover a language, add a folder with a
corpus and a `queries.json`; nothing else needs to change.

### Stress test

`bun run stress` runs the *built* program on open-source repositories and keeps the numbers, so a
change that makes indexing slower, hungrier or less accurate shows up. What repositories, what was
measured and every run live in `ANVESA_STRESS_HOME` (default `~/.anvesa/stress`), outside any
repository and never committed.

```sh
bun run stress add expressjs/express --stack web-framework --structure single --era legacy
bun run stress discover --language go --created-after 2025-03-01 --stars 300..8000 --add
bun run stress list --by language        # the flat manifest, viewed per language (or structure/complexity/era)
bun run stress setup                     # install the grammars the manifest needs, from this checkout
bun run stress run --language rust --complexity small,medium
bun run stress compare --window 3
```

The manifest is a flat map, `owner/name` to its factors: language and stack, `structure`
(single, monorepo, polyglot, nested), `complexity` (small to huge), `era` (legacy, modern, ai-era), an
optional `scope` folder for repositories too big to test whole (only that folder is checked out), and a
pinned commit so runs are comparable. Every filter takes several values (`--era legacy,ai-era`).

Declared factors are checked against what a run measures: source files and lines, package layout,
and, for the human-versus-assistant axis, the share of the last year's commits that carry an
assistant's mark and any agent files (`CLAUDE.md`, `AGENTS.md`, `.cursorrules`...).

A run indexes each repository from nothing (structure only, then embeddings unless the stress tool is given `--no-dense`),
indexes again, and asks about a seeded sample of its own symbols (exact name, in words, and callers).
It records time, CPU, peak memory, database size, files, symbols, link rates and query latency and
hit rates. `compare` sets each number of the latest execution against the average of up to three
earlier ones (`--window`), only over runs of the same commit of a repository. The report is neutral:
a time, size or rate further from that average than `--tolerance` (25%, and more than a floor that
ignores tiny differences) is shown as higher or lower, with its percentage; a count that moved is
shown as changed; it names each run's processor, since timings follow the machine. A repository whose
run did not finish is FATAL. `--fail-on-fatal` (on `run` and `compare`) exits 1 only then.

Every release runs this on its own build, over the repositories in `tooling/stress/release-repos.txt`,
after the golden suites with `--require-all`, with embeddings on (the default model, anvesa-code-150m),
and compares with the previous releases' numbers, which travel with each release as
`stress-history.tar.gz`. The report goes in the run's summary and the release's assets; only a
repository whose run did not finish stops the release. The first release records the baseline.

### Engineering standards

Enforced by Biome and the Grit plugins in `tooling/plugins/`. Each rule has failing and passing
fixtures in `tooling/fixtures/`.

1. **Typed errors only.** Throw an `AnvesaError` subclass (`@cntxt-labs/anvesa-core`) with a stable `code`
   (`<SUBSYSTEM>_<REASON>`), its subsystem, structured `context` and a `cause`. Never a built-in
   `Error`. Use `toAnvesaError` in `catch` blocks that receive unknown failures.
2. **No swallowed failures.** No empty `catch` (comment-only counts as empty) and no
   `.catch(() => {})`. Handle, wrap and rethrow, or return a typed result.
3. **No static caps or blind truncation.** No `slice(0, 500)`, `Math.min(x, 30)` or similar literal
   bounds. A limit comes from the caller, or is derived from a real constraint, and is reported
   through `LimitReport`. Use `paginate` and cursors for results and split text into more pieces
   rather than cutting it.
4. **Caller-owned time.** Timeouts and cancellation come from a `Deadline`. Nothing picks a timeout
   on the caller's behalf.

`DEFAULT_RESULT_LIMIT` (1000) is the backstop default: high enough not to shape results, there
so an unbounded result set is never returned by accident. `search` and `query` page at
`DEFAULT_SEARCH_LIMIT` (20) instead, or the project's `search.defaultLimit`, since people and models
read those pages; pass `--limit` or a cursor for more.

## Author & Attribution

Authored by **[@nimishph](https://github.com/nimishph)**.

## License

MIT © [Nimish Phalnikar](https://github.com/nimishph)
