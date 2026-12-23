import { isBrowserTaskDocument, type BrowserTaskDocument } from '../../electron/browserTaskDocument';
import { t } from './i18n';
export interface ScreenCaptureBundle {
  browserTaskDocument?: BrowserTaskDocument;
  browserTaskIssue?: string;
  image: string;
  detailImages: string[];
  detailStatus: 'complete' | 'unnecessary' | 'unavailable';
}

export function browserTaskNoticeKind(bundle: ScreenCaptureBundle): 'partial' | 'unavailable' | null {
  if (bundle.browserTaskDocument?.completeness === 'partial') return 'partial';
  if (bundle.browserTaskIssue) return 'unavailable';
  return null;
}

/** Only known extraction categories reach the notice; page-owned labels never do. */
export function browserTaskPartialNotice(bundle: ScreenCaptureBundle): string {
  const reasons = new Set<string>();
  for (const issue of (bundle.browserTaskDocument?.issues ?? []).slice(0, 32)) {
    if (issue === 'Не найдено полное условие') reasons.add(t('overlay.browserMissingStatement'));
    else if (issue === 'Связи графической схемы не представлены текстом') reasons.add(t('overlay.browserMissingSchema'));
    else if (issue.startsWith('Пустой раздел: ')) reasons.add(t('overlay.browserEmptySection'));
    else if (issue.startsWith('Недоступен полный редактор: ')) reasons.add(t('overlay.browserMissingEditor'));
    else if (issue.startsWith('Неподдерживаемая область: ')) reasons.add(t('overlay.browserUnsupportedSection'));
    else if (issue === 'Содержимое вложенных страниц недоступно') reasons.add(t('overlay.browserMissingFrame'));
    else if (issue === 'Не найдены доступные разделы задания') reasons.add(t('overlay.browserMissingSections'));
    else if (['Слишком много структурных областей страницы', 'Слишком много открытых редакторов',
      'Слишком много разделов задания', 'Загружено более 16 документов', 'Текст превышает 120000 символов'].includes(issue)) {
      reasons.add(t('overlay.browserDocumentLimit'));
    }
    if (reasons.size === 3) break;
  }
  return [t('overlay.browserTaskPartial'), ...reasons].join(' ');
}

export function normalizeScreenCaptureBundle(value: unknown): ScreenCaptureBundle {
  if (typeof value === 'string') return { image: value, detailImages: [], detailStatus: 'unnecessary' };
  const bundle = value as Partial<ScreenCaptureBundle> | null;
  const image = typeof bundle?.image === 'string' ? bundle.image : '';
  const details = bundle?.detailImages;
  const browser = {
    ...(isBrowserTaskDocument(bundle?.browserTaskDocument) ? { browserTaskDocument: bundle.browserTaskDocument } : {}),
    ...(typeof bundle?.browserTaskIssue === 'string' ? { browserTaskIssue: bundle.browserTaskIssue.slice(0, 1000) } : {}),
  };
  if (bundle?.detailStatus === 'complete' && Array.isArray(details) && details.length > 0
    && details.length <= 12 && details.every(detail => typeof detail === 'string' && detail.length > 0)
    && details.reduce((sum, detail) => sum + detail.length, 0) <= 800_000) {
    return { ...browser, image, detailImages: [...details], detailStatus: 'complete' };
  }
  return { ...browser, image, detailImages: [], detailStatus: bundle?.detailStatus === 'unnecessary' ? 'unnecessary' : 'unavailable' };
}

interface CaptureApi {
  platform?: string;
  overlay: {
    captureScreen?: () => Promise<string>;
    captureScreenDetailed?: () => Promise<ScreenCaptureBundle>;
  };
}

/** Created inside one request; never reuse this closure for another frame. */
export function createRequestScreenCapture(
  api: CaptureApi | undefined,
  alpha: boolean,
  missingCaptureMessage = 'Screen capture is available only in the desktop app',
) {
  let bundle = normalizeScreenCaptureBundle('');
  return {
    capture: async (): Promise<string> => {
      const overlay = api?.overlay;
      const value = alpha && api?.platform === 'win32' && overlay?.captureScreenDetailed
        ? await overlay.captureScreenDetailed()
        : await overlay?.captureScreen?.();
      if (value === undefined) throw new Error(missingCaptureMessage);
      bundle = normalizeScreenCaptureBundle(value);
      return bundle.image;
    },
    result: () => bundle,
  };
}
