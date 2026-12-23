export interface OverlayPrivacyWindow {
  isDestroyed(): boolean;
  setSkipTaskbar(skip: boolean): void;
  setAlwaysOnTop(alwaysOnTop: boolean, level?: 'pop-up-menu'): void;
  setContentProtection(enable: boolean): void;
  show(): void;
  showInactive(): void;
  moveTop(): void;
}

export type OverlayShowMode = 'active' | 'inactive';

/**
 * Keep the floating assistant out of task switching and screen capture.
 *
 * Windows can recreate native window styles while a transparent window is
 * shown. Applying these flags only while the BrowserWindow is hidden is not
 * sufficient, so callers enforce them on both sides of the native show.
 */
export function enforceOverlayWindowPrivacy(
  window: OverlayPrivacyWindow,
  contentProtected: boolean,
): boolean {
  if (window.isDestroyed()) return false;
  window.setSkipTaskbar(true);
  // Electron's default Windows topmost call can remain non-topmost; keep the
  // default one-argument call unchanged on macOS/Linux.
  if (process.platform === 'win32') window.setAlwaysOnTop(true, 'pop-up-menu');
  else window.setAlwaysOnTop(true);
  window.setContentProtection(contentProtected);
  return true;
}

export function showOverlayWindowPrivately(
  window: OverlayPrivacyWindow,
  contentProtected: boolean,
  mode: OverlayShowMode = 'active',
): boolean {
  if (!enforceOverlayWindowPrivacy(window, contentProtected)) return false;
  if (mode === 'inactive') window.showInactive();
  else window.show();
  // A saved “do not take focus” preference makes the native window
  // non-focusable. On Windows, show()/showInactive() can then leave it behind
  // the currently active main window even though it is always-on-top.
  // Raising the z-order explicitly keeps the preference without stealing focus.
  window.moveTop();
  return enforceOverlayWindowPrivacy(window, contentProtected);
}
