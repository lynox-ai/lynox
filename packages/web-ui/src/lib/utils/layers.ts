// The two layers of the toast rule; the rule itself is written at the container
// (ToastContainer.svelte). Whole class names, so Tailwind finds them in this file.

/** Standing toasts, inside the app shell: above every overlay. */
export const Z_TOAST = 'z-[10000]';

/** The app's only layers above a toast: the command palette and the three menus that open under
 *  the header (language, model, thread actions), each with its backdrop. */
export const Z_ABOVE_TOAST = 'z-[10010]';
