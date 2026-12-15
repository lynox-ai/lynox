import type { ToolEntry, IAgent } from '../../types/index.js';
import { containsEvictionMarker } from '../../core/artifact-eviction.js';
import { ArtifactFileRefusedError, ArtifactPlaceholderError, ArtifactVersionRefusedError, isArtifactId, type ArtifactStore } from '../../core/artifact-store.js';
import { artifactRefusal } from './fs.js';
import { singleLine } from '../../core/prompt-value.js';
import { chatThreadOf, stampWriterOf } from './private-thread.js';
import { StampedReadRefused } from '../../core/stamp-read-rule.js';
import { StampedWriteRefused } from '../../core/stamp-write-rule.js';
import { ifNonNull, ifReturned, ifTrue, withInstanceWrite } from '../../core/instance-trail.js';

interface ArtifactSaveInput {
  title: string;
  content: string;
  type?: 'html' | 'mermaid' | 'svg' | 'markdown' | 'csv' | 'tsv' | 'json' | 'text' | undefined;
  description?: string | undefined;
  id?: string | undefined;
}

interface ArtifactListInput {
  /* no params */
}

interface ArtifactDeleteInput {
  id: string;
}

/**
 * The store's refusal of a link or a file with a second name at an artifact's file, worded for
 * artifact_save: the same way out as the file tools give in the artifacts directory, a new
 * artifact without the id (ux U-138 a).
 */
function saveRefusal(err: ArtifactFileRefusedError): string {
  const cause = err.reason === 'link'
    ? `${err.path}: a link on the way to the file is not followed; nothing was written`
    : `${err.path} has more than one name (a hard link); artifact_save does not write such a file, so nothing was written`;
  return artifactRefusal(cause, err.path.slice(err.path.lastIndexOf('/') + 1));
}

/**
 * The same refusal met by artifact_restore. The content to keep is the version, which the model
 * does not hold: it reads it at its path and saves it as a new artifact (ux U-138 b).
 */
function restoreRefusal(err: ArtifactFileRefusedError, id: string, version: number, versionPath: string): string {
  const cause = err.reason === 'link'
    ? `${err.path}: a link on the way to the file is not followed`
    : `${err.path} has more than one name (a hard link); artifact_restore does not write such a file, so`;
  return `${cause}${err.reason === 'link' ? ';' : ''} nothing was restored, and artifact ${id} is unchanged. ` +
    `Tell the user that artifact ${id} could not be restored to v${version}, and that you are keeping v${version} as a new artifact instead. ` +
    `Read v${version} with read_file at ${versionPath}, then call artifact_save without an id, with that content: passing ${id} would write to the same file. ` +
    `In your reply, name the new artifact as the one that holds v${version}.`;
}

/** The longest title a refusal quotes back to the model. */
const REFUSAL_TITLE_MAX = 120;

/**
 * The same refusal for a stamped report (U-717). Its file and versions lie where no file tool
 * reads, so it names no path and offers no copy. It names the report by its title, which a later
 * chat cannot look up: the title is the model's or the user's own text, so it is put on one line
 * and cut before it goes back to the model.
 */
function stampedRestoreRefusal(err: ArtifactFileRefusedError, version: number, title: string | undefined): string {
  const why = err.reason === 'link'
    ? 'A link on the way to the report\'s file is not followed.'
    : 'The report\'s file has more than one name (a hard link), and artifact_restore does not write such a file.';
  // Cut by code point, so no half of a pair is left before the ellipsis; a quote in the title is
  // escaped, and so is a backslash, so neither can end the quotation the sentence puts around it.
  const points = [...(title === undefined ? '' : singleLine(title).trim())];
  const cut = points.length > REFUSAL_TITLE_MAX ? `${points.slice(0, REFUSAL_TITLE_MAX).join('')}…` : points.join('');
  const shown = cut.replace(/[\\"]/g, '\\$&');
  const tell = shown === ''
    ? `Tell the user that the report could not be restored to version ${version}.`
    : `Tell the user that the report "${shown}" could not be restored to version ${version}.`;
  return `${why} Nothing was restored, and the report is unchanged. ${tell}`;
}

/**
 * A stamped report's title for {@link stampedRestoreRefusal}, from its index entry only (the file
 * is what was just refused, and nothing is written on the way), or undefined when it cannot be read.
 */
function stampedTitle(store: ArtifactStore, id: string): string | undefined {
  try {
    return store.stampedTitleOf(id);
  } catch {
    return undefined;
  }
}

export const artifactSaveTool: ToolEntry<ArtifactSaveInput> = {
  // An update replaces content (the version ring holds the before-image); a save
  // without `id` only creates.
  undo: (input) => (input.id ? 'restorable' : 'compensatable'),
  definition: {
    name: 'artifact_save',
    description: 'Save, create, or update a persistent document, note, file, or artifact. Displays inline in the chat AND persists to the Artifacts gallery. PREFER `type: "markdown"` for comparison tables, tier overviews, recommendations, structured prose. Use a data type — `csv`/`tsv` for tabular/spreadsheet data, `json` for structured data, `text` for plain-text files/logs — for anything the user will open in another program (renders as a downloadable file). Reserve `type: "html"` ONLY for genuinely interactive output: dashboards with charts, clickable prototypes, time-series visualizations, mini-apps. Use `id` to update an existing artifact.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'Short descriptive title for the artifact' },
        content: { type: 'string', description: 'Markdown (for type markdown — preferred default), full HTML (for type html; images only as inline SVG or data: URLs, remote image URLs do not load), Mermaid syntax (for type mermaid), SVG markup (for type svg), or the raw file body for a data type (csv/tsv/json/text)' },
        type: { type: 'string', enum: ['markdown', 'html', 'mermaid', 'svg', 'csv', 'tsv', 'json', 'text'], description: 'Artifact type. Default: markdown. Use html only for interactive output (dashboards, prototypes, charts). Use csv/tsv/json/text for data the user will download as a file.' },
        description: { type: 'string', description: 'Optional one-line description' },
        id: { type: 'string', description: 'Existing artifact ID to update. Omit to create new.' },
      },
      required: ['title', 'content'],
    },
  },
  detailedGuidance:
    'markdown renders fast and costs far fewer tokens than hand-written HTML, and the user already gets a polished, shareable view — prefer it for anything prose-shaped. Never wrap raw CSV/TSV/JSON in a markdown or html artifact; emit it as the matching data type so it downloads as a file. When you DO use html (incl. slide decks): make it mobile-ready — fluid %/max-width, never a fixed page-px width — and light unless the user asked for dark. Never embed Web Speech API, TTS, audio controls, or media players in html artifacts — the chat UI already provides audio output. ' +
    'Images from other web addresses do not load in an html artifact — not in the chat, the gallery or a downloaded copy. Draw them as inline SVG, embed them as a data: URL, or leave them out; if the user asked for a specific image such as their logo, tell them in your reply that it cannot be shown from its web address.',
  handler: async (input: ArtifactSaveInput, agent: IAgent): Promise<string> => {
    const store = agent.toolContext.artifactStore;
    if (!store) return 'Artifact store not available.';

    // Before the save, not after: an update replaces the file, so a copied
    // placeholder would overwrite the real document.
    if (containsEvictionMarker(input.content)) {
      throw new Error(
        'artifact_save refused: `content` contains the engine\'s placeholder ' +
        '("[evicted after successful save …]", "[The body of this document was removed …]" or ' +
        '"[The content of this call was the engine\'s placeholder …]"). The engine leaves it in ' +
        'your context in place of text it took out of an earlier call; a copy of it is not a ' +
        'document. Nothing was saved, and any existing artifact is unchanged. To change an ' +
        'artifact, read_file its path and apply edit_file. To create one, write the full document ' +
        'into `content`. If read_file returns this placeholder too, the file itself holds it: ' +
        'artifact_history lists earlier versions, or write the document anew.',
      );
    }

    try {
      return saveArtifact(input, agent, store);
    } catch (err) {
      if (err instanceof ArtifactFileRefusedError) throw new Error(saveRefusal(err), { cause: err });
      throw err;
    }
  },
};

function saveArtifact(input: ArtifactSaveInput, agent: IAgent, store: NonNullable<IAgent['toolContext']['artifactStore']>): string {
    const threadId = chatThreadOf(agent);
    return withInstanceWrite(agent, {
      site: 'artifact_save#save', kind: () => (isArtifactId(input.id) ? 'save' : 'create'), store: 'artifacts',
      target: () => [['artifact', isArtifactId(input.id) ? input.id : undefined]],
      main: ['save'],
    }, (w) => {
      const artifact = w.run('save', () => store.save({
        title: input.title,
        content: input.content,
        ...(input.type ? { type: input.type } : {}),
        ...(input.description ? { description: input.description } : {}),
        ...(input.id ? { id: input.id } : {}),
        // The chat that made it, so the gallery and the API can link back: the agent's own thread,
        // or for a spawn_agent child or a workflow step the chat it runs for. The store keeps it on
        // later saves: an edit from another chat does not move where the artifact came from.
        ...(threadId ? { threadId } : {}),
      }, stampWriterOf(agent)), ifReturned);
      // A run with no chat names its own set of link targets instead (`AllowedTargets.runId`). Which
      // run saved this version is noted in run history; any other save clears the note for its
      // version. Best-effort: the save already holds, and a version with no note shows every
      // address as text.
      try {
        agent.toolContext.runHistory?.recordArtifactRun(artifact.id, artifact.version, !threadId ? agent.allowedTargets?.runId : undefined, input.content);
      } catch { /* the version shows no run's links */ }
      // Only an id the store chose: one passed in is the model's.
      if (!input.id && !artifact.overwrite) w.created('save', artifact.id);

      // Said by what the store did, not by what was asked: an id the index did not hold makes a
      // new artifact, and the model must not report it as an update (ux U-138). The first line
      // ends in "(id: …, vN)." and starts as isSuccessfulSaveResult expects: the chat reads the
      // id from that line end, and the eviction its start.
      // Unless a file already stood under that id: the store kept it as a version and replaced
      // it, and that is reported as the update it is.
      // A stamped report lies where no file tool reads: no path is named for it, nor for its versions.
      const stamped = artifact.stamped === true;
      const lines = artifact.overwrite
        ? [`Updated artifact "${artifact.title}" (id: ${artifact.id}, v${artifact.version}).`]
        : [`Created a new artifact "${artifact.title}" (id: ${artifact.id}, v${artifact.version}).`];
      if (!artifact.overwrite && input.id) lines.push(`No artifact with id ${input.id} existed, so this is a new one.`);
      if (!stamped) lines.push(`File: ${store.pathFor(artifact.id)}`);

      // Make an overwrite VISIBLE (it replaced existing content) and recoverable,
      // instead of silently clobbering a good version (2026-06-04).
      const ow = artifact.overwrite;
      if (ow) {
        const kb = (n: number): string => `${(n / 1024).toFixed(1)} KB`;
        const pct = ow.previousBytes > 0
          ? ` (${ow.newBytes >= ow.previousBytes ? '+' : ''}${Math.round((ow.newBytes - ow.previousBytes) / ow.previousBytes * 100)}%)`
          : '';
        lines.push(
          `Replaced v${ow.previousVersion}: ${kb(ow.previousBytes)} → ${kb(ow.newBytes)}${pct}.` +
          (ow.backupPath && !stamped ? ` Previous version backed up to ${ow.backupPath} — read_file it to recover.` : ''),
        );
        if (ow.significant) {
          lines.push(
            `⚠ Large rewrite — the new content is less than half the previous size. ` +
            `If you meant to make a targeted change rather than replace the whole document, ` +
            (stamped
              ? `go back with artifact_restore to v${ow.previousVersion} and save the change again.`
              : `recover from the backup above and apply a find/replace edit instead.`),
          );
        }
      }

      lines.push(stamped
        ? `To revise it, call artifact_save again with id ${artifact.id} and the whole document. This report holds data read through a store connection, so it is kept apart and is not shown in the gallery yet. Tell the user that it is saved but cannot be opened yet, and give them its content here in the chat if they need it now.`
        : `To revise it, read_file this path and apply a targeted edit (find/replace) instead of ` +
          `re-sending the whole document — the gallery picks up the change automatically.`);
      return lines.join('\n');
    });
}

export const artifactListTool: ToolEntry<ArtifactListInput> = {
  definition: {
    name: 'artifact_list',
    description: 'List all saved artifacts.',
    input_schema: {
      type: 'object' as const,
      properties: {},
    },
  },
  handler: async (_input: ArtifactListInput, agent: IAgent): Promise<string> => {
    const store = agent.toolContext.artifactStore;
    if (!store) return 'Artifact store not available.';

    const artifacts = store.list(stampWriterOf(agent));
    if (artifacts.length === 0) return 'No saved artifacts.';

    // Include the on-disk path so a revise/read doesn't guess it wrong — the
    // agent burned two failed read_file calls + a `find` guessing the path in
    // the lynox Marktanalyse thread (2026-06-04). A stamped report has no path a file tool reads.
    return artifacts.map(a =>
      `[${a.type}] ${a.id} "${a.title}" (v${a.version}, updated ${a.updatedAt.slice(0, 10)})` +
      `${a.description ? ` — ${a.description}` : ''}\n  ` +
      (a.stamped === true ? 'holds data read through a store connection: no file path; revise it with artifact_save' : `path: ${store.pathFor(a.id)}`)
    ).join('\n');
  },
};

export const artifactDeleteTool: ToolEntry<ArtifactDeleteInput> = {
  undo: 'restorable',
  destructive: { mode: 'data' },
  definition: {
    name: 'artifact_delete',
    description: 'Delete a saved artifact by ID.',
    input_schema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'Artifact ID to delete' },
      },
      required: ['id'],
    },
  },
  handler: async (input: ArtifactDeleteInput, agent: IAgent): Promise<string> => {
    const store = agent.toolContext.artifactStore;
    if (!store) return 'Artifact store not available.';

    let deleted: boolean;
    try {
      deleted = withInstanceWrite(agent, { site: 'artifact_delete#delete', kind: 'delete', store: 'artifacts', target: () => [['artifact', isArtifactId(input.id) ? input.id : undefined]], main: ['delete'] }, (w) =>
        w.run('delete', () => store.delete(input.id, stampWriterOf(agent)), ifTrue));
    } catch (err) {
      if (err instanceof StampedReadRefused || err instanceof StampedWriteRefused) return err.message;
      throw err;
    }
    // The notes of which run saved which version go with the artifact.
    if (deleted) {
      try { agent.toolContext.runHistory?.forgetArtifactRuns(input.id); } catch { /* a leftover note binds only the text its run saved */ }
    }
    return deleted ? `Deleted artifact ${input.id}.` : `Artifact ${input.id} not found.`;
  },
};

interface ArtifactHistoryInput {
  id: string;
}

interface ArtifactRestoreInput {
  id: string;
  version: number;
}

export const artifactHistoryTool: ToolEntry<ArtifactHistoryInput> = {
  definition: {
    name: 'artifact_history',
    description: "List an artifact's prior versions (newest first) so you can recover an earlier draft after an overwrite. Roll back with artifact_restore.",
    input_schema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'Artifact ID' },
      },
      required: ['id'],
    },
  },
  handler: async (input: ArtifactHistoryInput, agent: IAgent): Promise<string> => {
    const store = agent.toolContext.artifactStore;
    if (!store) return 'Artifact store not available.';
    const reader = stampWriterOf(agent);
    let current: ReturnType<typeof store.get>;
    let hist: ReturnType<typeof store.history>;
    try {
      current = store.get(input.id, reader);
      if (!current) return `Artifact ${input.id} not found.`;
      hist = store.history(input.id, reader);
    } catch (err) {
      if (err instanceof StampedReadRefused) return err.message;
      throw err;
    }
    if (hist.length === 0) {
      return `Artifact "${current.title}" is at v${current.version} with no earlier versions stored yet.`;
    }
    const kb = (n: number): string => `${(n / 1024).toFixed(1)} KB`;
    const lines = hist.map(h => `  v${h.version} · ${kb(h.bytes)} · saved ${h.savedAt.slice(0, 16).replace('T', ' ')}`);
    return (
      `"${current.title}" (id: ${input.id}) — current v${current.version}.\n` +
      `Prior versions (newest first):\n${lines.join('\n')}\n` +
      `Roll back with artifact_restore { id: "${input.id}", version: <n> }.`
    );
  },
};

export const artifactRestoreTool: ToolEntry<ArtifactRestoreInput> = {
  undo: 'restorable',
  definition: {
    name: 'artifact_restore',
    description: 'Restore an artifact to a prior version (from artifact_history). Reversible — the current content is snapshotted first.',
    input_schema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'Artifact ID' },
        version: { type: 'number', description: 'Version number to restore (from artifact_history)' },
      },
      required: ['id', 'version'],
    },
  },
  handler: async (input: ArtifactRestoreInput, agent: IAgent): Promise<string> => {
    const store = agent.toolContext.artifactStore;
    if (!store) return 'Artifact store not available.';
    let restored: ReturnType<typeof store.restore>;
    try {
      restored = withInstanceWrite(agent, {
        site: 'artifact_restore#change', kind: 'change', store: 'artifacts',
        target: () => [['artifact', isArtifactId(input.id) ? input.id : undefined], ['version', Number.isInteger(input.version) ? input.version : undefined]],
        main: ['restore'],
      }, (w) => w.run('restore', () => store.restore(input.id, input.version, stampWriterOf(agent)), ifNonNull));
    } catch (err) {
      if (err instanceof ArtifactFileRefusedError) {
        const message = store.stampOf(input.id) === null
          ? restoreRefusal(err, input.id, input.version, store.versionPathFor(input.id, input.version))
          : stampedRestoreRefusal(err, input.version, stampedTitle(store, input.id));
        throw new Error(message, { cause: err });
      }
      if (err instanceof ArtifactVersionRefusedError) {
        return `v${String(input.version)} of artifact ${input.id} is a link or has more than one name, so it was not read; nothing was restored, and the artifact is unchanged. Use artifact_history to pick another version.`;
      }
      if (!(err instanceof ArtifactPlaceholderError)) throw err;
      return `Could not restore — v${String(input.version)} of artifact ${input.id} holds only the engine's placeholder, not a document. Nothing was restored, and the artifact is unchanged. Use artifact_history to pick another version.`;
    }
    if (!restored) {
      return `Could not restore — artifact ${input.id} or version ${String(input.version)} not found. Use artifact_history to see available versions.`;
    }
    // The restored text is a new version no run saved: clear any note for that version number.
    try {
      agent.toolContext.runHistory?.recordArtifactRun(restored.id, restored.version, undefined, restored.content);
    } catch { /* the hash still binds an old note to the text that run saved */ }
    return (
      `Restored "${restored.title}" to the content of v${input.version} ` +
      `(now saved as v${restored.version}, id: ${restored.id}). The previous content is kept in history, so this is reversible.`
    );
  },
};
