/**
 * What a reader other than the owner reads of a bulk run, on every route that answers with one: an
 * allowlist of top-level fields, never a denylist, so a top-level field added to the run's status or
 * to the run page's answer reaches such a reader only once it is named here. A field named in
 * `BULK_RUN_MANDATE_NEUTRAL` reads its neutral value; one named in neither is left out. A named
 * field that holds an object passes whole: what it holds is not projected here.
 */

/** Fields such a reader reads as the owner does. */
export const BULK_RUN_MANDATE_SEES: ReadonlySet<string> = new Set([
  // The run's status, as every route lists it.
  'applied', 'atomic', 'changes', 'checksumBinding', 'checksumNote', 'conflicts', 'costCapUsd', 'costUsd', 'createdAt',
  'deselected', 'failed', 'failedOnce', 'failureLimit', 'foundAsPlanned', 'haltKey', 'haltReason', 'heads',
  'hostRewrote', 'id', 'invalidReasons', 'judge', 'kind', 'list', 'maxTargets', 'passUnclear', 'phase',
  'probeConfirmed', 'purged', 'resumeOpen', 'resumeSends', 'resumeTries', 'sentUnknown', 'shopAddedMarkup',
  'sourceRunId', 'startDomains', 'supersededBy', 'targetCollection', 'targetSystem', 'total', 'undo', 'undone',
  'unread', 'writeForm', 'writeMethod',
  // What the run page adds to it.
  'consentFields', 'hiddenAddsTargets', 'hiddenUncheckedTargets', 'judgeModel', 'judgeOutliers', 'judgeOwnKey',
  'judgeServedBy', 'judgesHtml', 'listFilters', 'listFirstPage', 'listForm', 'listNote',
  'listTitlesNotFound', 'plannedFromShopChat', 'probe', 'probeBlock', 'probeOwn', 'resumesAt',
  'retentionBlocked', 'undoOpen', 'undoUntil', 'undoable', 'undoableParts', 'undoneBy', 'unsourced',
  'valuesFromShopData',
]);

/**
 * Fields for the owner's acts and the owner's reading alone, with what any other reader reads in
 * their place: the checksum an approval or a list's start presents, the judge's rule, the owner's own
 * reading of the verdicts, the connection's owner, and the confirmation of an unmeasured write form,
 * which names a halt whose cause is the owner's alone.
 */
export const BULK_RUN_MANDATE_NEUTRAL: Readonly<Record<string, null | false>> = {
  checksum: null,
  connectedBy: null,
  judgeRule: null,
  judgeRuleHash: null,
  judgeSample: null,
  judgeSeen: null,
  listStartChecksum: null,
  ruleFromArtifact: null,
  wooProductsOnly: false,
  writeFormAsks: false,
  writeFormConfirmation: null,
  writeFormNote: null,
};

/** A run as a reader other than the owner reads it; the owner's own read is `run` itself. */
export function bulkRunForReader<T extends object>(run: T, owner: boolean): T {
  if (owner) return run;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(run)) {
    if (Object.hasOwn(BULK_RUN_MANDATE_NEUTRAL, key)) out[key] = BULK_RUN_MANDATE_NEUTRAL[key];
    else if (BULK_RUN_MANDATE_SEES.has(key)) out[key] = value;
  }
  return out as T;
}
