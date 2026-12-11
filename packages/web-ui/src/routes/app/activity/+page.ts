import { redirect } from '@sveltejs/kit';
import type { PageLoad } from './$types';
import { addToast } from '$lib/stores/toast.svelte.js';
import { t } from '$lib/i18n.svelte.js';
import { formerBulkRunsTarget } from '$lib/stores/planned-bulk-run.js';

/**
 * Bulk runs moved from a tab here to Automation (`/app/hub?section=bulk`). The former address
 * (`?tab=bulk`, with or without `&run=<id>`) leads there before this page renders, so the overview
 * neither flashes nor loads. The app renders in the browser only (`ssr = false`), so the note can be
 * shown here: once per browser tab, like the one for the former /app/automation address.
 *
 * Security: the target is fixed in `formerBulkRunsTarget`; only a run id in the ledger's form is
 * carried along.
 */
export const load: PageLoad = ({ url }) => {
  const target = formerBulkRunsTarget(url.searchParams);
  if (target === null) return;
  if (typeof sessionStorage !== 'undefined' && !sessionStorage.getItem('moved_bulk_runs_to_automation')) {
    sessionStorage.setItem('moved_bulk_runs_to_automation', '1');
    addToast(t('hub.bulk_moved_toast'), 'info', 6000);
  }
  throw redirect(301, target);
};
