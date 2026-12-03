// === Documents this conversation created ===
//
// The Google files (documents, spreadsheets, uploaded files) that a create call in this
// conversation made, by the ID the provider's answer gave. Once foreign content is in the
// conversation, a write to exactly such an ID passes the origin check without a question
// (`ToolEntry.writeTargetsWhenLatched`): the file is one lynox made here, so no outside text chose
// it. Only a create's answer adds to it: an ID a list or a search returned, or one a read
// document names, is never noted, since a list also shows files someone else shared. A file
// created into a folder is not noted either, and a file lynox moved is forgotten: it lies where
// the model put it, and a folder someone else shared makes it readable to them.
//
// Kept apart from `OwnerKnownTargets` on purpose: that reader is derived from the owner's words
// alone and has no way to add a target. This set belongs to the conversation, as
// `SearchResultAddresses` does: every agent the session builds for it, and every sub-agent and
// workflow step it starts, share one holder. A reloaded thread starts empty, which asks more,
// not less.

/** The shape of a Google file ID; anything else is never noted. */
const FILE_ID = /^[A-Za-z0-9_-]{10,}$/;

export class CreatedDocuments {
  private readonly _ids = new Set<string>();

  /** Notes the ID a create call's answer gave. A value in another shape is left out. */
  note(id: unknown): void {
    if (typeof id === 'string' && FILE_ID.test(id)) this._ids.add(id);
  }

  /** Forgets a file a move took elsewhere; any value, the call's input as the model wrote it. */
  forget(id: unknown): void {
    if (typeof id === 'string') this._ids.delete(id);
  }

  /** Whether a create call in this conversation made the file with exactly this ID. */
  has(id: string): boolean {
    return this._ids.has(id);
  }
}
