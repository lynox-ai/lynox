export interface ToastAction {
	label: string;
	handler: () => void;
}

export interface Toast {
	id: number;
	message: string;
	type: 'success' | 'error' | 'info';
	action?: ToastAction;
}

let toasts = $state<Toast[]>([]);
let nextId = 0;

/** `durationMs` null keeps the toast until the person closes it: for a message they have to act
 *  on. (Not `Infinity`: `setTimeout` takes that as 1 ms.) */
export function addToast(
	message: string,
	type: Toast['type'] = 'info',
	durationMs: number | null = 3000,
	action?: ToastAction,
): void {
	const id = nextId++;
	toasts.push(action ? { id, message, type, action } : { id, message, type });
	if (durationMs === null) return;
	setTimeout(() => {
		toasts = toasts.filter((t) => t.id !== id);
	}, durationMs);
}

export function dismissToast(id: number): void {
	toasts = toasts.filter((t) => t.id !== id);
}

export function getToasts(): Toast[] {
	return toasts;
}

// Where the toasts are drawn. The app shell's root is `position: fixed`, its own stacking context,
// so a container outside it stands over everything in it whatever their z-index: the command
// palette and the header's menus included. Inside the shell the shell draws the toasts itself and
// the root layout's container stands down, so there is one container on every route.
// The count is plain, the flag reactive and only ever written here: the claim runs inside the
// container's effect, which must not come to depend on what it writes.
let shellHosts = 0;
let hostClaimed = $state(false);

/** The shell's container claims the place; call the returned function when it goes. */
export function claimToastHost(): () => void {
	shellHosts++;
	hostClaimed = true;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		shellHosts--;
		hostClaimed = shellHosts > 0;
	};
}

/** True while a container inside the app shell draws the toasts. */
export function toastHostClaimed(): boolean {
	return hostClaimed;
}
