import type { BrowserTaskDocument } from './browserTaskDocument';
export const SCREEN_CAPTURE_THUMBNAIL_SIZE = { width: 1440, height: 900 } as const;
export const SCREEN_CAPTURE_MAX_JPEG_BYTES = 400_000;
// Завершаем захват раньше защитного таймаута renderer (10 секунд).
export const SCREEN_CAPTURE_TIMEOUT_MS = 8_000;
export const SCREEN_CAPTURE_NATIVE_SIZE = { width: 5120, height: 2880 } as const;

export interface ScreenCaptureBundle {
  browserTaskDocument?: BrowserTaskDocument;
  browserTaskIssue?: string;
  image: string;
  detailImages: string[];
  detailStatus: 'complete' | 'unnecessary' | 'unavailable';
}

export interface NativeDetailImage extends ScreenCaptureImage {
  crop(rect: { x: number; y: number; width: number; height: number }): ScreenCaptureImage;
}

/** All crops are native pixels of the very same captured image. */
export function screenCaptureBundle(source: NativeDetailImage): ScreenCaptureBundle {
  const image = screenCaptureDataUrl(source);
  const { width, height } = source.getSize();
  if (width <= 1440 && height <= 900) {
    return { image, detailImages: [], detailStatus: 'unnecessary' };
  }
  const unavailable: ScreenCaptureBundle = { image, detailImages: [], detailStatus: 'unavailable' };
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0
    || width > 5120 || height > 2880) return unavailable;
  const positions = (length: number, tile: number) => {
    const result = [0];
    while (result[result.length - 1] + tile < length) {
      result.push(Math.min(result[result.length - 1] + tile - 64, length - tile));
    }
    return result;
  };
  const tileWidth = Math.min(width, 1536);
  const tileHeight = Math.min(height, 1152);
  const xs = positions(width, tileWidth);
  const ys = positions(height, tileHeight);
  if (xs.length * ys.length > 12) return unavailable;
  try {
    const tiles = ys.flatMap(y => xs.map(x => source.crop({ x, y, width: tileWidth, height: tileHeight })));
    for (const quality of [90, 75, 55, 35, 25]) {
      const jpegs = tiles.map(tile => tile.toJPEG(quality));
      if (jpegs.some(jpeg => !jpeg.length) || jpegs.reduce((sum, jpeg) => sum + jpeg.length, 0) > 600_000) continue;
      const detailImages = jpegs.map(jpeg => `data:image/jpeg;base64,${jpeg.toString('base64')}`);
      if (detailImages.reduce((sum, url) => sum + url.length, 0) <= 800_000) {
        return { image, detailImages, detailStatus: 'complete' };
      }
    }
  } catch {
    // Detail failure must not prevent an ordinary overview response.
  }
  return unavailable;
}

const JPEG_QUALITIES = [55, 45, 35, 25] as const;
const FALLBACK_WIDTHS = [1440, 1200, 1024, 800] as const;

export interface ScreenCaptureImage {
  getSize(): { width: number; height: number };
  resize(options: { width: number; quality: 'good' }): ScreenCaptureImage;
  toJPEG(quality: number): Buffer;
}

export interface ScreenCaptureOverlayWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  hide(): void;
}

/**
 * Electron may receive a second vision request while the first one is still
 * waiting for the hidden overlay to leave the Windows compositor. Keep those
 * captures strictly ordered so every request performs its own hide/settle/
 * capture/restore cycle instead of photographing a half-restored overlay.
 */
export class ScreenCaptureCoordinator {
  private tail: Promise<void> = Promise.resolve();

  run<T>(capture: () => Promise<T>): Promise<T> {
    const result = this.tail.then(capture);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

const waitForOverlayToLeaveDesktop = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 60);
  });

/**
 * Capture the desktop behind SkillCue, never SkillCue itself. Hiding the
 * transparent overlay is more reliable than relying on optional Windows
 * content-protection flags, and showInactive restores it without stealing
 * focus from the interview window.
 */
export async function captureScreenWithoutOverlay<T>(
  overlay: ScreenCaptureOverlayWindow | null,
  capture: () => Promise<T>,
  restoreInactive: () => void,
  settle: () => Promise<void> = waitForOverlayToLeaveDesktop,
  timeoutMs: number = SCREEN_CAPTURE_TIMEOUT_MS,
): Promise<T> {
  const shouldRestore = Boolean(
    overlay && !overlay.isDestroyed() && overlay.isVisible(),
  );
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (shouldRestore) overlay!.hide();
  try {
    // Единственный владелец finally — ограниченная операция, а не native Promise.
    // Запоздалое завершение native-захвата не восстанавливает окно нового владельца.
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        finished = true;
        reject(new Error('SCREEN_CAPTURE_TIMEOUT'));
      }, timeoutMs);
    });
    const operation = async () => {
      if (shouldRestore) await settle();
      if (finished) throw new Error('SCREEN_CAPTURE_TIMEOUT');
      return capture();
    };
    return await Promise.race([operation(), deadline]);
  } finally {
    finished = true;
    clearTimeout(timer);
    if (shouldRestore && overlay && !overlay.isDestroyed()) restoreInactive();
  }
}

/**
 * Keep vision requests quick and bounded even for a noisy 4K desktop. Most UI
 * screenshots fit at 1440 px / quality 55; photographs progressively fall
 * back to a lower JPEG quality and then a smaller width.
 */
export function encodeScreenCapture(image: ScreenCaptureImage): Buffer {
  let current = image;
  let smallest: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  for (const width of FALLBACK_WIDTHS) {
    const size = current.getSize();
    if (size.width > width) current = current.resize({ width, quality: 'good' });

    for (const quality of JPEG_QUALITIES) {
      const jpeg = current.toJPEG(quality);
      if (!smallest.length || jpeg.length < smallest.length) smallest = jpeg;
      if (jpeg.length <= SCREEN_CAPTURE_MAX_JPEG_BYTES) return jpeg;
    }
  }

  return smallest;
}

export function screenCaptureDataUrl(image: ScreenCaptureImage): string {
  const jpeg = encodeScreenCapture(image);
  return jpeg.length ? `data:image/jpeg;base64,${jpeg.toString('base64')}` : '';
}
