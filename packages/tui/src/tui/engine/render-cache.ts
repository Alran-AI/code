/**
 * Shared render cache buster for TUI layout.
 *
 * TuiBase registers a callback here via setRenderCacheBuster. Container.invalidate()
 * invokes invalidateRenderCache(), which calls the registered callback to clear the
 * persistent render cache so subsequent layouts re-render invalidated components.
 */

let _buster: (() => void) | undefined;

export function setRenderCacheBuster(cb: (() => void) | undefined): void {
	_buster = cb;
}

export function invalidateRenderCache(): void {
	_buster?.();
}
