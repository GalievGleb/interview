import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { browserCandidatePaths } from './hhBrowserAssistant';
import { unsupportedUpdateMessage } from './updateError';

const desktopRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopRoot, '..', '..');

describe('macOS desktop distribution', () => {
  it('discovers the standard macOS browser app bundles used by HH automation', () => {
    const candidates = browserCandidatePaths('darwin', { HOME: '/Users/tester' });

    expect(candidates).toEqual(expect.arrayContaining([
      {
        label: 'Google Chrome',
        executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      },
      {
        label: 'Microsoft Edge',
        executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      },
      {
        label: 'Google Chrome',
        executable: '/Users/tester/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      },
    ]));
  });

  it('builds, smoke-tests, and publishes native Apple silicon and Intel DMGs', () => {
    const workflow = fs.readFileSync(
      path.join(repoRoot, '.github', 'workflows', 'release.yml'),
      'utf8',
    );

    expect(workflow).toContain('runs-on: ${{ matrix.runner }}');
    expect(workflow).toMatch(/runner:\s*macos-(15|26)/);
    expect(workflow).toContain('arch: arm64');
    expect(workflow).toContain('runner: macos-15-intel');
    expect(workflow).toContain('arch: x64');
    expect(workflow).toContain('skillcue-backend');
    expect(workflow).toContain('Smoke-test packaged macOS app');
    expect(workflow).toContain('NSAudioCaptureUsageDescription');
    expect(workflow).toContain('plutil');
    expect(workflow).toContain('SkillCue-macOS-${{ matrix.arch }}.dmg');
    expect(workflow).toContain('gh release upload');
  });

  it('packages the macOS audio-capture permission required by the Electron runtime', () => {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(desktopRoot, 'package.json'), 'utf8'),
    ) as {
      build: { electronVersion: string; mac: { minimumSystemVersion: string; extendInfo: Record<string, string> } };
    };

    expect(Number(packageJson.build.electronVersion.split('.')[0])).toBeGreaterThanOrEqual(39);
    expect(Number(packageJson.build.mac.minimumSystemVersion.split('.')[0])).toBeGreaterThanOrEqual(13);
    expect(packageJson.build.mac.extendInfo.NSAudioCaptureUsageDescription).toContain('system audio');
    expect(packageJson.build.mac.extendInfo.NSMicrophoneUsageDescription).toContain('microphone');

    const entitlements = fs.readFileSync(
      path.join(desktopRoot, 'build', 'entitlements.mac.plist'),
      'utf8',
    );
    expect(entitlements).toContain('com.apple.security.device.audio-input');
    expect(entitlements).toContain('com.apple.security.cs.allow-jit');
    expect(entitlements).toContain('com.apple.security.cs.disable-library-validation');
  });

  it('embeds the configured account endpoint in macOS Stable releases', () => {
    const macConfig = fs.readFileSync(path.join(desktopRoot, 'electron-builder.mac.cjs'), 'utf8');
    expect(macConfig).toContain("'https://skill-cue.ru/account'");
    expect(macConfig).toContain('loadGoogleOAuthMetadata');
    const mainSource = fs.readFileSync(path.join(desktopRoot, 'electron', 'main.ts'), 'utf8');
    expect(mainSource).toContain('if (!ACCOUNT_API_URL) return;');
  });

  it('uses native macOS window controls and does not request Windows update metadata', () => {
    const mainSource = fs.readFileSync(
      path.join(desktopRoot, 'electron', 'main.ts'),
      'utf8',
    );

    expect(mainSource).toContain("titleBarStyle: 'hiddenInset'");
    expect(mainSource).toContain("process.platform === 'win32'");
    expect(mainSource).toContain('if (!isAutoUpdateSupported) return;');
    expect(unsupportedUpdateMessage('stable')).toMatch(/macOS.*сайта/iu);
  });

  it('offers both macOS architectures on the Russian and English landing pages', () => {
    for (const relative of ['landing/index.html', 'landing/en/index.html']) {
      const source = fs.readFileSync(path.join(repoRoot, relative), 'utf8');
      // A Mac-only prerelease must not depend on the Windows/Intel latest tag.
      expect(source).toContain('/releases/download/v0.1.16/SkillCue-macOS-arm64.dmg');
      expect(source).toContain('/releases/download/v0.1.15/SkillCue-macOS-x64.dmg');
    }
  });
});
