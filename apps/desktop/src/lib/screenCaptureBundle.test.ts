import { describe, expect, it, vi } from 'vitest';
import * as bundleModule from './screenCaptureBundle';
import { ScreenRequestCoordinator } from './screenRequestCoordinator';

describe('request-local screen details', () => {
  it('reports partial and failed browser capture without claiming full text', () => {
    const base: bundleModule.ScreenCaptureBundle = {
      image: 'overview', detailImages: [], detailStatus: 'unnecessary',
    };
    expect(bundleModule.browserTaskNoticeKind(base)).toBeNull();
    expect(bundleModule.browserTaskNoticeKind({ ...base, browserTaskIssue: 'BROWSER_NOT_CONNECTED' })).toBe('unavailable');
    expect(bundleModule.browserTaskNoticeKind({ ...base, browserTaskDocument: {
      version: 1, captureId: 'capture-1', tabId: 8, documentId: 'task-1',
      url: 'https://example.com/task', title: 'Task', revision: 'rev-1',
      capturedAtMs: 1000, completeness: 'partial', issues: ['editor unavailable'],
      documents: [{ id: 'statement', role: 'statement', label: 'Task', language: 'text', text: 'partial text' }],
    } })).toBe('partial');
  });
  it('preserves the localized desktop-only error when capture is unavailable', async () => {
    const request = bundleModule.createRequestScreenCapture(undefined, true, 'Снимок доступен только в приложении');
    await expect(request.capture()).rejects.toThrow('Снимок доступен только в приложении');
  });
  it('normalizes overview-only frames without retaining previous details', () => {
    expect(bundleModule).toHaveProperty('normalizeScreenCaptureBundle');
    const normalize = bundleModule.normalizeScreenCaptureBundle;
    expect(normalize('overviewB')).toEqual({ image: 'overviewB', detailImages: [], detailStatus: 'unnecessary' });
    expect(normalize({ image: 'overviewA', detailImages: ['tileA'], detailStatus: 'complete' })).toEqual({
      image: 'overviewA', detailImages: ['tileA'], detailStatus: 'complete',
    });
    expect(normalize({ image: 'overviewB', detailImages: ['tileA'], detailStatus: 'unavailable' })).toEqual({
      image: 'overviewB', detailImages: [], detailStatus: 'unavailable',
    });
  });
  it('a late cancelled capture cannot attach tileA to imageB', async () => {
    expect(bundleModule).toHaveProperty('createRequestScreenCapture');
    const create = bundleModule.createRequestScreenCapture;
    let resolveOld!: (value: bundleModule.ScreenCaptureBundle) => void;
    const old = create({ platform: 'win32', overlay: {
      captureScreenDetailed: () => new Promise<bundleModule.ScreenCaptureBundle>(resolve => { resolveOld = resolve; }),
    } }, true);
    const next = create({ platform: 'win32', overlay: { captureScreen: async () => 'imageB' } }, true);
    const coordinator = new ScreenRequestCoordinator({ captureTimeoutMs: 1000 });
    const requests: unknown[] = [];
    coordinator.start({ capture: old.capture, startStream: () => {
      requests.push(old.result()); return () => {};
    }, onTerminal: () => {} });
    await Promise.resolve();
    coordinator.cancelActive();
    coordinator.start({ capture: next.capture, startStream: (image) => {
      requests.push({ image, details: next.result().detailImages }); return () => {};
    }, onTerminal: () => {} });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    resolveOld({ image: 'imageA', detailImages: ['tileA'], detailStatus: 'complete' });
    await Promise.resolve(); await Promise.resolve();
    expect(requests).toEqual([{ image: 'imageB', details: [] }]);
    coordinator.cancelActive();
  });
  it.each([['darwin', true], ['win32', false]])('preserves old capture on %s with alpha=%s', async (platform, alpha) => {
    expect(bundleModule).toHaveProperty('createRequestScreenCapture');
    const request = bundleModule.createRequestScreenCapture({ platform, overlay: {
      captureScreen: async () => 'legacy',
      captureScreenDetailed: async () => { throw new Error('must not call details'); },
    } }, alpha);
    expect(await request.capture()).toBe('legacy');
    expect(request.result().detailImages).toEqual([]);
  });
});
