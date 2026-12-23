import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { bindOverlayShortcutLifecycle } from './overlayShortcutLifecycle';

const mainSource = fs.readFileSync(path.resolve(__dirname, 'main.ts'), 'utf8');

function fakeOverlayWindow() {
  const handlers = new Map<string, Array<() => void>>();
  return {
    on: vi.fn((event: string, handler: () => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    }),
    emit(event: string) {
      for (const handler of handlers.get(event) ?? []) handler();
    },
    webContents: { send: vi.fn() },
  };
}

describe('overlay shortcut lifecycle', () => {
  it('routes hide shortcuts through the hide-only lifecycle', () => {
    expect(mainSource).toContain('hideOverlayOnly(overlayWindowSlot.peek())');
    expect(mainSource).not.toContain(
      'function hideOverlay(): void {\n  hideOverlayAndShowMain(overlayWindowSlot.peek(), mainWindow);',
    );
  });

  it('keeps Escape scoped to overlay visibility without changing stable movement', () => {
    const callbacks = new Map<string, () => void>();
    const shortcuts = {
      register: vi.fn((accelerator: string, callback: () => void) => {
        callbacks.set(accelerator, callback);
        return true;
      }),
      unregister: vi.fn(),
    };
    const hideOverlay = vi.fn();
    const overlay = fakeOverlayWindow();

    bindOverlayShortcutLifecycle(overlay, shortcuts, hideOverlay);
    overlay.emit('show');

    callbacks.get('Escape')?.();
    expect(hideOverlay).toHaveBeenCalledOnce();
    expect(shortcuts.register).not.toHaveBeenCalledWith(
      'Control+Enter',
      expect.any(Function),
    );

    overlay.emit('hide');
    expect(shortcuts.unregister).toHaveBeenCalledWith('Escape');
    expect(shortcuts.unregister).not.toHaveBeenCalledWith('Control+Enter');
  });

  it('moves and scrolls an unfocused overlay while it is visible', () => {
    const callbacks = new Map<string, () => void>();
    const shortcuts = {
      register: vi.fn((accelerator: string, callback: () => void) => {
        callbacks.set(accelerator, callback);
        return true;
      }),
      unregister: vi.fn((accelerator: string) => callbacks.delete(accelerator)),
    };
    const move = vi.fn();
    const scroll = vi.fn();
    const navigateHistory = vi.fn();
    const selectViewTab = vi.fn();
    const overlay = fakeOverlayWindow();

    bindOverlayShortcutLifecycle(overlay, shortcuts, vi.fn(), {
      move,
      scroll,
      navigateHistory,
      selectViewTab,
      step: 40,
    });
    overlay.emit('show');

    callbacks.get('CommandOrControl+Right')?.();
    callbacks.get('CommandOrControl+Up')?.();
    callbacks.get('CommandOrControl+Left')?.();
    callbacks.get('CommandOrControl+Down')?.();
    callbacks.get('CommandOrControl+Shift+Up')?.();
    callbacks.get('CommandOrControl+Shift+Down')?.();
    callbacks.get('CommandOrControl+Shift+Left')?.();
    callbacks.get('CommandOrControl+Shift+Right')?.();
    callbacks.get('CommandOrControl+Alt+1')?.();
    callbacks.get('CommandOrControl+Alt+2')?.();
    expect(move).toHaveBeenNthCalledWith(1, 40, 0);
    expect(move).toHaveBeenNthCalledWith(2, 0, -40);
    expect(move).toHaveBeenNthCalledWith(3, -40, 0);
    expect(move).toHaveBeenNthCalledWith(4, 0, 40);
    expect(scroll).toHaveBeenNthCalledWith(1, -1);
    expect(scroll).toHaveBeenNthCalledWith(2, 1);
    expect(navigateHistory).toHaveBeenNthCalledWith(1, -1);
    expect(navigateHistory).toHaveBeenNthCalledWith(2, 1);
    expect(selectViewTab).toHaveBeenNthCalledWith(1, 'live');
    expect(selectViewTab).toHaveBeenNthCalledWith(2, 'screen');

    overlay.emit('hide');
    expect(shortcuts.unregister).toHaveBeenCalledWith('CommandOrControl+Right');
    expect(shortcuts.unregister).toHaveBeenCalledWith('CommandOrControl+Up');
    expect(shortcuts.unregister).toHaveBeenCalledWith('CommandOrControl+Shift+Down');
    expect(shortcuts.unregister).toHaveBeenCalledWith('CommandOrControl+Shift+Left');
    expect(shortcuts.unregister).toHaveBeenCalledWith('CommandOrControl+Shift+Right');
    expect(shortcuts.unregister).toHaveBeenCalledWith('CommandOrControl+Alt+1');
    expect(shortcuts.unregister).toHaveBeenCalledWith('CommandOrControl+Alt+2');
    expect(shortcuts.register).not.toHaveBeenCalledWith(
      'CommandOrControl+\\',
      expect.any(Function),
    );
    expect(shortcuts.unregister).not.toHaveBeenCalledWith('CommandOrControl+\\');
  });

  it.each(['CommandOrControl+Alt+0', 'CommandOrControl+Alt+O'])('toggles click-through via %s and releases it on hide', (accelerator) => {
    const callbacks = new Map<string, () => void>();
    const shortcuts = {
      register: vi.fn((accelerator: string, callback: () => void) => {
        callbacks.set(accelerator, callback);
        return true;
      }),
      unregister: vi.fn(),
    };
    const toggle = vi.fn();
    const overlay = fakeOverlayWindow();

    bindOverlayShortcutLifecycle(overlay, shortcuts, vi.fn(), undefined, { toggle });
    overlay.emit('show');
    callbacks.get(accelerator)?.();

    expect(toggle).toHaveBeenCalledOnce();
    overlay.emit('hide');
    expect(shortcuts.unregister).toHaveBeenCalledWith(accelerator);
  });

  it('enables global movement and scrolling in every build while the overlay is visible', () => {
    expect(mainSource).toContain(
      "win.webContents.send('overlay:scroll', direction)",
    );
    expect(mainSource).not.toContain('isDeveloperBuild ? { move: moveOverlay');
  });

  it('uses a native Windows tool window and one protected show path', () => {
    expect(mainSource).toContain("process.platform === 'win32' ? { type: 'toolbar' as const } : {}");
    expect(mainSource).toContain('showOverlayWindowPrivately(win, overlayContentProtectionEnabled, mode)');
    expect(mainSource).toContain("win.on('show', () => {");
    expect(mainSource).not.toContain('prepareOverlayForOpen(win);\n    win.show();');
  });
});
