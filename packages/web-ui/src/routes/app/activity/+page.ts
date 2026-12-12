import { redirect } from '@sveltejs/kit';
import type { PageLoad } from './$types';
import { BULK_MOVED_NOTE, formerBulkRunsTarget } from '$lib/stores/planned-bulk-run.js';

/**
 * Bulk runs moved from a tab here to Automation (`/app/hub?section=bulk`). The former address
 * (`?tab=bulk`, with or without `&run=<id>`) leads there before this page renders, so the overview
 * neither flashes nor loads. The note that says so is only marked here, once per browser tab: the
 * interface's language is set after this load, so Automation shows it once it renders.
 *
 * Security: the target is fixed in `formerBulkRunsTarget`; only a run id in the ledger's form is
 * carried along.
 */
export const load: PageLoad = ({ url }) => {
  const target = formerBulkRunsTarget(url.searchParams);
  if (target === null) return;
  if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(BULK_MOVED_NOTE) === null) {
    sessionStorage.setItem(BULK_MOVED_NOTE, 'pending');
  }
  throw redirect(301, target);
};
