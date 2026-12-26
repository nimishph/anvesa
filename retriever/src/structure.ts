/**
 * The data behind the UI's Structure view: what anvesa's structural walk makes of one file, stage by stage
 * (the syntax tree's kinds, what the mapping keeps, the outline, symbols, calls, imports, gaps),
 * and the functions that share a shape across the project.
 *
 * Files are parsed afresh on request with the native encoder, the same calls `anvesa index` makes,
 * so the view shows the file as it is on disk now. Only files the workspace walk offers can be
 * read: a path is looked up in that list, never joined onto the root as given.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DOCUMENT_LANGUAGE, Workspace, walkSources } from '@cntxt-labs/anvesa-indexer';
import {
  extractFactsNative,
  findClones,
  isNativeLanguage,
  MappingRegistry,
  type WNode,
  walk,
} from '@cntxt-labs/anvesa-structural';
import { requireRustSyntax } from '@cntxt-labs/anvesa-syntax';

/** Larger files are listed but not walked here: the view is for reading, not bulk work. */
const MAX_FILE_BYTES = 512 * 1024;
/** How many files the clone search reads at most; the answer says how many it left out. */
const MAX_CLONE_FILES = 2000;

export interface StructureFile {
  readonly path: string;
  readonly language: string;
  readonly size: number;
  /** Whether the native encoder reads this language (the view walks only those). */
  readonly native: boolean;
}

/** One outline node as JSON: attributes as an object, in the order the encoder set them. */
export interface OutlineJson {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly OutlineJson[];
}

export interface KindCount {
  readonly kind: string;
  readonly count: number;
}

export interface FileStructure {
  readonly path: string;
  readonly language: string;
  readonly source: string;
  readonly cst: { readonly nodes: number; readonly kinds: readonly KindCount[] };
  /** Syntax kinds that became outline nodes, with how many did. */
  readonly kept: readonly KindCount[];
  readonly stats: { readonly nodes: number; readonly deepest: number; readonly omitted: number };
  readonly outline: OutlineJson;
  readonly facts: unknown;
}

/** What the clone search read, and each file it did not, with why. */
export interface ClonesJson {
  readonly groups: readonly CloneJson[];
  readonly files: number;
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
}

export interface CloneJson {
  readonly key: string;
  readonly shapeNodes: number | undefined;
  readonly occurrences: readonly {
    readonly path: string;
    readonly tag: string;
    readonly name: string | undefined;
    readonly startLine: number | undefined;
  }[];
}

/** A path the view was asked for that the workspace walk does not offer. */
export class UnknownFileError extends Error {
  readonly code = 'STRUCTURE_UNKNOWN_FILE';
}

/** A file the view will not walk: too large, or in a language read only on web-tree-sitter. */
export class UnwalkableFileError extends Error {
  readonly code = 'STRUCTURE_UNWALKABLE_FILE';
}

function outlineJson(node: WNode): OutlineJson {
  return {
    tag: node.tag,
    attrs: Object.fromEntries(node.attrs),
    children: node.children.map(outlineJson),
  };
}

/** The Structure view of one project root. */
export class StructureSource {
  readonly #root: string;
  readonly #mappings = new MappingRegistry();
  #files: Promise<readonly StructureFile[]> | undefined;

  constructor(root: string) {
    this.#root = root;
  }

  /** The project's source files, as the index walk finds them. Read once, then kept. */
  files(refresh = false): Promise<readonly StructureFile[]> {
    if (refresh || !this.#files) {
      this.#files = this.#walk();
      // A failed walk is not kept: the next request tries again.
      this.#files.catch(() => {
        this.#files = undefined;
      });
    }
    return this.#files;
  }

  async #walk(): Promise<readonly StructureFile[]> {
    const workspace = await Workspace.open({ root: this.#root });
    const found: StructureFile[] = [];
    for await (const entry of walkSources(workspace)) {
      if (entry.language === DOCUMENT_LANGUAGE) continue;
      found.push({
        path: entry.path,
        language: entry.language,
        size: entry.size,
        native: isNativeLanguage(entry.language) && !!this.#mappings.mappingFor(entry.language),
      });
    }
    return found.sort((a, b) => a.path.localeCompare(b.path));
  }

  async #lookup(path: string): Promise<StructureFile> {
    const file = (await this.files()).find((candidate) => candidate.path === path);
    if (!file) throw new UnknownFileError(`${path} is not a source file of this project`);
    if (!file.native) {
      throw new UnwalkableFileError(`${file.language} is not parsed natively, so it is not shown`);
    }
    if (file.size > MAX_FILE_BYTES) {
      throw new UnwalkableFileError(
        `${path} is ${Math.round(file.size / 1024)} KB; the view walks files up to ${MAX_FILE_BYTES / 1024} KB`,
      );
    }
    return file;
  }

  async #extract(file: StructureFile, source: string) {
    const mapping = this.#mappings.mappingFor(file.language);
    if (!mapping) throw new UnwalkableFileError(`no mapping for ${file.language}`);
    const extracted = extractFactsNative(file.path, file.language, source, mapping);
    if (!extracted) throw new UnwalkableFileError(`the native addon could not read ${file.path}`);
    return extracted;
  }

  /** Every stage of the walk for one file. */
  async file(path: string): Promise<FileStructure> {
    const file = await this.#lookup(path);
    const source = await readFile(join(this.#root, file.path), 'utf8');
    const extracted = await this.#extract(file, source);

    const binding = requireRustSyntax('show the syntax tree of a file');
    const topology = JSON.parse(
      binding.inspectTopologyNative?.(file.language, [
        { path: file.path, language: file.language, source },
      ]) ?? '{"nodes":0,"types":[]}',
    ) as { nodes: number; types: [string, { count: number }][] };

    const kept = new Map<string, number>();
    for (const { node } of walk(extracted.root)) {
      const kind = node.attrs.get('kind');
      if (kind) kept.set(kind, (kept.get(kind) ?? 0) + 1);
    }
    const byCount = (entries: Iterable<[string, number]>): KindCount[] =>
      [...entries]
        .map(([kind, count]) => ({ kind, count }))
        .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));

    return {
      path: file.path,
      language: file.language,
      source,
      cst: {
        nodes: topology.nodes,
        kinds: byCount(topology.types.map(([kind, info]) => [kind, info.count])),
      },
      kept: byCount(kept),
      stats: extracted.stats,
      outline: outlineJson(extracted.root),
      facts: extracted.facts,
    };
  }

  /** Callables that share a body shape (identifiers and literals ignored) across the project. */
  async clones(): Promise<ClonesJson> {
    const skipped: { path: string; reason: string }[] = [];
    const walkable: StructureFile[] = [];
    for (const file of await this.files()) {
      if (!file.native) continue;
      if (file.size > MAX_FILE_BYTES) {
        skipped.push({ path: file.path, reason: `larger than ${MAX_FILE_BYTES / 1024} KB` });
      } else if (walkable.length >= MAX_CLONE_FILES) {
        skipped.push({ path: file.path, reason: `past the first ${MAX_CLONE_FILES} files` });
      } else {
        walkable.push(file);
      }
    }
    const roots: { path: string; root: WNode }[] = [];
    for (const file of walkable) {
      try {
        const source = await readFile(join(this.#root, file.path), 'utf8');
        roots.push({ path: file.path, root: (await this.#extract(file, source)).root });
      } catch (err) {
        // Removed since the walk, say: reported, and the rest still compared.
        skipped.push({ path: file.path, reason: err instanceof Error ? err.message : String(err) });
      }
    }
    const groups = findClones(roots, { by: 'shape' }).map((group) => ({
      key: group.key,
      shapeNodes: group.shapeNodes,
      occurrences: group.occurrences.map((o) => ({
        path: o.path,
        tag: o.tag,
        name: o.name,
        startLine: o.startLine,
      })),
    }));
    return { groups, files: roots.length, skipped };
  }
}
