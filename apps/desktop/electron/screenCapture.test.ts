import { afterEach, describe, expect, it, vi } from 'vitest';
import * as captureModule from './screenCapture';
import {
  captureScreenWithoutOverlay,
  encodeScreenCapture,
  ScreenCaptureCoordinator,
  screenCaptureDataUrl,
  SCREEN_CAPTURE_MAX_JPEG_BYTES,
  type ScreenCaptureImage,
} from './screenCapture';

function noisyImage(width: number): ScreenCaptureImage {
  return {
    getSize: () => ({ width, height: Math.round((width * 9) / 16) }),
    resize: ({ width: nextWidth }) => noisyImage(nextWidth),
    toJPEG: (quality) => Buffer.alloc(Math.ceil(width * quality * 12)),
  };
}

describe('same-frame native details', () => {
  function source(bytes: (q: number) => number = () => 1000) {
    const bounds: { x: number; y: number; width: number; height: number }[] = [];
    const qualities: number[] = [];
    const image = {
      ...noisyImage(3840),
      crop: (rect: typeof bounds[number]) => {
        bounds.push(rect);
        return { ...noisyImage(rect.width), toJPEG: (q: number) => {
          qualities.push(q); return Buffer.alloc(bytes(q));
        } };
      },
    };
    return { image, bounds, qualities };
  }
  it('keeps six native 4K crops covering the independent bottom-right pixel boundary', () => {
    expect(captureModule).toHaveProperty('screenCaptureBundle');
    const f = source();
    const bundle = captureModule.screenCaptureBundle(f.image);
    expect(bundle.detailStatus).toBe('complete');
    expect(bundle.detailImages).toHaveLength(6);
    expect(f.bounds).toEqual([
      { x: 0, y: 0, width: 1536, height: 1152 },
      { x: 1472, y: 0, width: 1536, height: 1152 },
      { x: 2304, y: 0, width: 1536, height: 1152 },
      { x: 0, y: 1008, width: 1536, height: 1152 },
      { x: 1472, y: 1008, width: 1536, height: 1152 },
      { x: 2304, y: 1008, width: 1536, height: 1152 },
    ]);
    expect(f.bounds.some(b => b.x <= 3839 && b.x + b.width > 3839
      && b.y <= 2159 && b.y + b.height > 2159)).toBe(true);
  });
  it('retries the whole noisy grid uniformly rather than leaking partial tiles', () => {
    expect(captureModule).toHaveProperty('screenCaptureBundle');
    const f = source(q => q === 90 ? 120000 : 90000);
    const bundle = captureModule.screenCaptureBundle(f.image);
    expect(bundle.detailStatus).toBe('complete');
    expect(bundle.detailImages).toHaveLength(6);
    expect(f.qualities).toEqual([...Array(6).fill(90), ...Array(6).fill(75)]);
    const impossible = source(() => 120000);
    expect(captureModule.screenCaptureBundle(impossible.image)).toMatchObject({
      detailStatus: 'unavailable', detailImages: [],
    });
  });
  it('includes data URL prefixes in the transport budget at the raw-byte ceiling', () => {
    const f = source(q => q === 90 ? 100000 : 99900);
    const bundle = captureModule.screenCaptureBundle(f.image);
    expect(bundle.detailStatus).toBe('complete');
    expect(bundle.detailImages.reduce((sum, url) => sum + url.length, 0)).toBeLessThanOrEqual(800000);
    expect(f.qualities).toEqual([...Array(6).fill(90), ...Array(6).fill(75)]);
  });
});

describe('screen capture compression', () => {
  it('progressively compresses a noisy desktop below the request budget', () => {
    const jpeg = encodeScreenCapture(noisyImage(2560));

    expect(jpeg.length).toBeGreaterThan(0);
    expect(jpeg.length).toBeLessThanOrEqual(SCREEN_CAPTURE_MAX_JPEG_BYTES);
  });

  it('returns a JPEG data URL accepted by the vision endpoint', () => {
    expect(screenCaptureDataUrl(noisyImage(1440))).toMatch(/^data:image\/jpeg;base64,/);
  });

  it('hides a visible overlay before capture and restores it without stealing focus', async () => {
    const calls: string[] = [];
    const overlay = {
      isDestroyed: () => false,
      isVisible: () => true,
      hide: () => calls.push('hide'),
    };

    const result = await captureScreenWithoutOverlay(
      overlay,
      async () => {
        calls.push('capture');
        return 'image';
      },
      () => calls.push('restore-inactive'),
      async () => {
        calls.push('settle');
      },
    );

    expect(result).toBe('image');
    expect(calls).toEqual(['hide', 'settle', 'capture', 'restore-inactive']);
  });

  it('restores the overlay even when desktop capture fails', async () => {
    const calls: string[] = [];
    const overlay = {
      isDestroyed: () => false,
      isVisible: () => true,
      hide: () => calls.push('hide'),
    };

    await expect(
      captureScreenWithoutOverlay(
        overlay,
        async () => {
          calls.push('capture');
          throw new Error('capture failed');
        },
        () => calls.push('restore-inactive'),
        async () => {
          calls.push('settle');
        },
      ),
    ).rejects.toThrow('capture failed');
    expect(calls).toEqual(['hide', 'settle', 'capture', 'restore-inactive']);
  });

  it('captures immediately when the overlay is already hidden', async () => {
    const calls: string[] = [];
    const overlay = {
      isDestroyed: () => false,
      isVisible: () => false,
      hide: () => calls.push('hide'),
    };

    await captureScreenWithoutOverlay(
      overlay,
      async () => {
        calls.push('capture');
        return 'image';
      },
      () => calls.push('restore-inactive'),
      async () => {
        calls.push('settle');
      },
    );

    expect(calls).toEqual(['capture']);
  });

  it('serializes concurrent captures so every request gets a clean settled desktop', async () => {
    const calls: string[] = [];
    let visible = true;
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const overlay = {
      isDestroyed: () => false,
      isVisible: () => visible,
      hide: () => {
        visible = false;
        calls.push('hide');
      },
    };
    const restore = () => {
      visible = true;
      calls.push('restore-inactive');
    };
    const settle = async () => {
      calls.push('settle');
    };
    const coordinator = new ScreenCaptureCoordinator();

    const first = coordinator.run(() =>
      captureScreenWithoutOverlay(
        overlay,
        async () => {
          calls.push('capture:first');
          markFirstStarted();
          await firstBlocked;
          return 'first';
        },
        restore,
        settle,
      ),
    );
    const second = coordinator.run(() =>
      captureScreenWithoutOverlay(
        overlay,
        async () => {
          calls.push('capture:second');
          return 'second';
        },
        restore,
        settle,
      ),
    );

    await firstStarted;
    expect(calls).toEqual(['hide', 'settle', 'capture:first']);
    releaseFirst();
    await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second']);
    expect(calls).toEqual([
      'hide',
      'settle',
      'capture:first',
      'restore-inactive',
      'hide',
      'settle',
      'capture:second',
      'restore-inactive',
    ]);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('screen capture deadline ownership', () => {
  afterEach(() => vi.useRealTimers());

  function fixture(initiallyVisible = true, initiallyDestroyed = false) {
    vi.useFakeTimers();
    const calls: string[] = [];
    let visible = initiallyVisible;
    let destroyed = initiallyDestroyed;
    let restoreAllowed = true;
    const coordinator = new ScreenCaptureCoordinator();
    const overlay = {
      isDestroyed: () => destroyed,
      isVisible: () => visible,
      hide: () => { visible = false; calls.push('hide'); },
    };
    const run = (name: string, pending: Promise<string>, settle = async () => {}) =>
      coordinator.run(() => captureScreenWithoutOverlay(overlay, () => {
        calls.push(name);
        return pending;
      }, () => {
        if (restoreAllowed) { visible = true; calls.push('restore'); }
      }, settle, 100));
    return {
      calls, run,
      get visible() { return visible; },
      destroy() { destroyed = true; visible = false; },
      dismiss() { restoreAllowed = false; visible = false; },
    };
  }

  it('restores a stalled capture and releases the queue for a real retry', async () => {
    const f = fixture();
    const first = f.run('first', deferred<string>().promise).catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.visible).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toBeInstanceOf(Error);
    expect(f.visible).toBe(true);
    await expect(f.run('retry', Promise.resolve('new image'))).resolves.toBe('new image');
    expect(f.calls).toEqual(['hide', 'first', 'restore', 'hide', 'retry', 'restore']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['resolve', 'reject'] as const)('ignores late old %s while a new capture owns the hidden overlay', async (completion) => {
    const f = fixture();
    const old = deferred<string>();
    const first = f.run('first', old.promise).catch((error) => error);
    const current = deferred<string>();
    const second = f.run('second', current.promise);
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toBeInstanceOf(Error);
    expect(f.calls).toEqual(['hide', 'first', 'restore', 'hide', 'second']);
    if (completion === 'resolve') old.resolve('stale image');
    else old.reject(new Error('late native failure'));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.visible).toBe(false);
    expect(f.calls).toEqual(['hide', 'first', 'restore', 'hide', 'second']);
    current.resolve('current image');
    await expect(second).resolves.toBe('current image');
    expect(f.calls.at(-1)).toBe('restore');
    expect(f.calls.filter((call) => call === 'restore')).toHaveLength(2);
  });

  it('does not capture after a timed-out settle completes late', async () => {
    const f = fixture();
    const settle = deferred<void>();
    const first = f.run('stale capture', Promise.resolve('old'), () => settle.promise)
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toBeInstanceOf(Error);
    settle.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls).toEqual(['hide', 'restore']);
    expect(f.visible).toBe(true);
  });

  it('restores once after rejection and clears its deadline before retry', async () => {
    const f = fixture();
    const native = deferred<string>();
    const first = f.run('first', native.promise).catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    native.reject(new Error('native capture failed'));
    expect((await first).message).toBe('native capture failed');
    await vi.advanceTimersByTimeAsync(100);
    await expect(f.run('retry', Promise.resolve('image'))).resolves.toBe('image');
    expect(f.calls).toEqual(['hide', 'first', 'restore', 'hide', 'retry', 'restore']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([[false, false], [true, true]])('bounds capture without showing an initially hidden/destroyed overlay (%s/%s)', async (visible, destroyed) => {
    const f = fixture(visible, destroyed);
    const first = f.run('first', deferred<string>().promise).catch((error) => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toBeInstanceOf(Error);
    await expect(f.run('retry', Promise.resolve('image'))).resolves.toBe('image');
    expect(f.calls).toEqual(['first', 'retry']);
  });

  it.each(['destroy', 'dismiss'] as const)('does not reopen the overlay after %s during capture', async (action) => {
    const f = fixture();
    const first = f.run('first', deferred<string>().promise).catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    f[action]();
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toBeInstanceOf(Error);
    expect(f.visible).toBe(false);
    expect(f.calls).toEqual(['hide', 'first']);
  });
});
