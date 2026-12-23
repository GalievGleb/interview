import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const BACKUP_VERSION = 1 as const;
const MAX_FILE_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_RENDERER_VALUE_LENGTH = 5_000_000;
const DATABASE_PATH = 'backend-data/copilot.sqlite';
const DATABASE_COMPANIONS = [
  'backend-data/copilot.sqlite-wal',
  'backend-data/copilot.sqlite-shm',
] as const;

const ALLOWED_FILES = new Set([
  'backend-data/copilot.sqlite',
  'backend-data/copilot.sqlite-wal',
  'backend-data/copilot.sqlite-shm',
  'hh-browser-assistant.json',
  'hh-chat-browser.json',
  'interview-calendar.json',
  'main-settings.json',
]);

const ALLOWED_RENDERER_KEYS = new Set([
  'skillcue.lang',
  'skillcue.theme',
  'skillcue.answerLanguage',
  'skillcue.answerModes',
  'skillcue.answerMode',
  'skillcue.candidate-path.v1',
  'skillcue.growth-profile.v1',
  'skillcue.hhHrProfileDrafts.v1',
  'skillcue.prepare.draft.v1',
  'skillcue.prepare.resume-source',
  'skillcue.vacancyReview.sessions.v1',
  'skillcue.vacancyReview.deleted.v1',
  'skillcue:session-knowledge:v1',
  'skillcue:session-knowledge-epoch:v1',
  'copilot-live-prefs',
  'fast-answer',
  'skillcue.answerChime',
  'skillcue.overlaySmart',
  'skillcue.overlayStealth',
  'skillcue.overlayAvoidFocus',
  'skillcue.overlayUseScreen',
  'skillcue.overlayHideWidget',
  'skillcue.overlayOpacity',
  'skillcue.overlayQuickGuideSeen.v1',
  'skillcue.skipTaskbar',
  'skillcue.sidebarCollapsed',
]);

interface BackupManifestFile {
  path: string;
  size: number;
  sha256: string;
}

interface BackupArchive {
  manifest: {
    version: number;
    createdAt: string;
    files: BackupManifestFile[];
  };
  files: Record<string, string>;
  rendererStorage: Record<string, string>;
}

export class BackupService {
  private readonly maxTotalBytes: number;

  constructor(
    private readonly userDataDir: string,
    private readonly now: () => Date = () => new Date(),
    limits: Readonly<{ maxTotalBytes?: number }> = {},
  ) {
    this.maxTotalBytes = limits.maxTotalBytes ?? MAX_TOTAL_BYTES;
  }

  exportTo(destination: string, rendererStorage: Record<string, string>) {
    const files: Record<string, string> = {};
    const manifestFiles: BackupManifestFile[] = [];
    let totalBytes = 0;
    for (const relative of ALLOWED_FILES) {
      const source = this.safeTarget(relative);
      if (!fs.existsSync(source) || !fs.statSync(source).isFile()) continue;
      const content = fs.readFileSync(source);
      if (content.length > MAX_FILE_BYTES) throw new Error('BACKUP_TOO_LARGE');
      totalBytes += content.length;
      if (totalBytes > this.maxTotalBytes) throw new Error('BACKUP_TOO_LARGE');
      files[relative] = content.toString('base64');
      manifestFiles.push({
        path: relative,
        size: content.length,
        sha256: sha256(content),
      });
    }

    const safeRendererStorage: Record<string, string> = {};
    for (const [key, value] of Object.entries(rendererStorage)) {
      if (!ALLOWED_RENDERER_KEYS.has(key) || typeof value !== 'string') continue;
      if (value.length > MAX_RENDERER_VALUE_LENGTH) throw new Error('BACKUP_TOO_LARGE');
      safeRendererStorage[key] = value;
    }
    const archive: BackupArchive = {
      manifest: {
        version: BACKUP_VERSION,
        createdAt: this.now().toISOString(),
        files: manifestFiles,
      },
      files,
      rendererStorage: safeRendererStorage,
    };
    const serialized = JSON.stringify(archive);
    if (Buffer.byteLength(serialized, 'utf8') > this.maxTotalBytes) throw new Error('BACKUP_TOO_LARGE');
    const compressed = zlib.gzipSync(serialized, { level: 9 });
    if (compressed.length > this.maxTotalBytes) throw new Error('BACKUP_TOO_LARGE');

    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const temporaryDestination = path.join(
      path.dirname(destination),
      `.${path.basename(destination)}.${process.pid}.${crypto.randomUUID()}.tmp`,
    );
    try {
      fs.writeFileSync(temporaryDestination, compressed, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporaryDestination, destination);
    } catch (error) {
      fs.rmSync(temporaryDestination, { force: true });
      throw error;
    }
    return {
      path: destination,
      manifestVersion: BACKUP_VERSION,
      fileCount: manifestFiles.length,
      rendererKeyCount: Object.keys(safeRendererStorage).length,
      createdAt: archive.manifest.createdAt,
    };
  }

  preview(source: string) {
    const archive = this.readAndValidate(source);
    return {
      manifestVersion: BACKUP_VERSION,
      createdAt: archive.manifest.createdAt,
      fileCount: archive.manifest.files.length,
      rendererKeyCount: Object.keys(archive.rendererStorage).length,
    };
  }

  /** Validated bytes stay private; apply cannot re-read a replaced source path. */
  prepare(source: string) {
    const bytes = fs.readFileSync(source);
    const archive = this.readAndValidate(bytes);
    return {
      digest: sha256(bytes),
      preview: {
        manifestVersion: BACKUP_VERSION,
        createdAt: archive.manifest.createdAt,
        fileCount: archive.manifest.files.length,
        rendererKeyCount: Object.keys(archive.rendererStorage).length,
      },
      rendererStorage: { ...archive.rendererStorage },
      apply: (currentRendererStorage: Record<string, string>) => this.applyArchive(archive, currentRendererStorage),
    };
  }

  apply(source: string, currentRendererStorage: Record<string, string> = {}) {
    const archive = this.readAndValidate(source);
    return this.applyArchive(archive, currentRendererStorage);
  }

  private applyArchive(archive: BackupArchive, currentRendererStorage: Record<string, string>) {
    const rollbackDir = path.join(this.userDataDir, 'backups');
    const stamp = this.now().toISOString().replace(/[:.]/gu, '-');
    const rollbackPath = path.join(rollbackDir, `rollback-${stamp}.skillcue-backup`);
    this.exportTo(rollbackPath, currentRendererStorage);
    const rollbackArchive = this.readAndValidate(rollbackPath);
    const importedPaths = new Set(archive.manifest.files.map((entry) => entry.path));
    const mutationPaths = new Set(importedPaths);
    if (importedPaths.has(DATABASE_PATH)) {
      for (const companion of DATABASE_COMPANIONS) mutationPaths.add(companion);
    }
    const stagingDir = path.join(rollbackDir, `.import-${stamp}-${crypto.randomUUID()}`);
    const staged = new Map<string, string>();
    let mutationsStarted = false;
    try {
      fs.mkdirSync(stagingDir, { recursive: false, mode: 0o700 });
      for (const [index, entry] of archive.manifest.files.entries()) {
        const stagedPath = path.join(stagingDir, String(index));
        fs.writeFileSync(stagedPath, Buffer.from(archive.files[entry.path], 'base64'), { mode: 0o600 });
        staged.set(entry.path, stagedPath);
      }

      mutationsStarted = true;
      for (const relative of ALLOWED_FILES) {
        if (!mutationPaths.has(relative)) continue;
        const target = this.safeTarget(relative);
        const stagedPath = staged.get(relative);
        if (stagedPath) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.renameSync(stagedPath, target);
        } else {
          fs.rmSync(target, { force: true });
        }
      }
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch (error) {
      if (mutationsStarted) {
        const rollbackErrors = this.restoreFiles(rollbackArchive, mutationPaths);
        try {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        } catch (cleanupError) {
          rollbackErrors.push(cleanupError);
        }
        if (rollbackErrors.length > 0) {
          const rollbackFailure = new Error(`BACKUP_ROLLBACK_FAILED:${rollbackPath}`, { cause: error }) as Error & {
            rollbackErrors: unknown[];
          };
          rollbackFailure.rollbackErrors = rollbackErrors;
          throw rollbackFailure;
        }
      } else {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
      throw error;
    }
    return { rollbackPath, rendererStorage: archive.rendererStorage };
  }

  private readAndValidate(source: string | Buffer): BackupArchive {
    let archive: BackupArchive;
    try {
      const compressed = typeof source === 'string' ? fs.readFileSync(source) : source;
      if (compressed.length > this.maxTotalBytes) throw new Error('BACKUP_TOO_LARGE');
      archive = JSON.parse(zlib.gunzipSync(compressed, { maxOutputLength: this.maxTotalBytes }).toString('utf8')) as BackupArchive;
    } catch (error) {
      if (error instanceof Error && error.message === 'BACKUP_TOO_LARGE') throw error;
      throw new Error('BACKUP_INVALID', { cause: error });
    }

    if (
      archive?.manifest?.version !== BACKUP_VERSION ||
      !Array.isArray(archive.manifest.files) ||
      !archive.files || typeof archive.files !== 'object' ||
      !archive.rendererStorage || typeof archive.rendererStorage !== 'object' ||
      Number.isNaN(Date.parse(archive.manifest.createdAt))
    ) throw new Error('BACKUP_INVALID');

    let totalBytes = 0;
    const listed = new Set<string>();
    for (const entry of archive.manifest.files) {
      if (!entry || typeof entry.path !== 'string' || !ALLOWED_FILES.has(entry.path)) {
        throw new Error('BACKUP_PATH_INVALID');
      }
      this.safeTarget(entry.path);
      if (listed.has(entry.path)) throw new Error('BACKUP_INVALID');
      listed.add(entry.path);
      const encoded = archive.files[entry.path];
      if (typeof encoded !== 'string') throw new Error('BACKUP_INVALID');
      const content = Buffer.from(encoded, 'base64');
      totalBytes += content.length;
      if (
        content.length !== entry.size || content.length > MAX_FILE_BYTES ||
        totalBytes > this.maxTotalBytes || sha256(content) !== entry.sha256
      ) throw new Error('BACKUP_CHECKSUM_INVALID');
    }
    if (Object.keys(archive.files).some((file) => !listed.has(file))) throw new Error('BACKUP_INVALID');
    if (DATABASE_COMPANIONS.some((companion) => listed.has(companion)) && !listed.has(DATABASE_PATH)) {
      throw new Error('BACKUP_INVALID');
    }
    for (const [key, value] of Object.entries(archive.rendererStorage)) {
      if (!ALLOWED_RENDERER_KEYS.has(key) || typeof value !== 'string' || value.length > MAX_RENDERER_VALUE_LENGTH) {
        throw new Error('BACKUP_RENDERER_DATA_INVALID');
      }
    }
    return archive;
  }

  private restoreFiles(rollbackArchive: BackupArchive, mutationPaths: Set<string>): unknown[] {
    const rollbackErrors: unknown[] = [];
    const originalFiles = new Set(rollbackArchive.manifest.files.map((entry) => entry.path));
    for (const relative of mutationPaths) {
      const target = this.safeTarget(relative);
      try {
        if (!originalFiles.has(relative)) {
          fs.rmSync(target, { force: true });
          continue;
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const restorePath = path.join(
          path.dirname(target),
          `.${path.basename(target)}.${process.pid}.${crypto.randomUUID()}.restore`,
        );
        try {
          fs.writeFileSync(restorePath, Buffer.from(rollbackArchive.files[relative], 'base64'), {
            mode: 0o600,
            flag: 'wx',
          });
          fs.renameSync(restorePath, target);
        } finally {
          fs.rmSync(restorePath, { force: true });
        }
      } catch (error) {
        rollbackErrors.push(error);
      }
    }
    return rollbackErrors;
  }

  private safeTarget(relative: string): string {
    const normalized = relative.replace(/\\/gu, '/');
    if (
      path.isAbsolute(relative) || normalized.startsWith('/') ||
      normalized.split('/').some((part) => !part || part === '.' || part === '..')
    ) throw new Error('BACKUP_PATH_INVALID');
    const root = path.resolve(this.userDataDir);
    const target = path.resolve(root, ...normalized.split('/'));
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw new Error('BACKUP_PATH_INVALID');
    return target;
  }
}

function sha256(content: Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function rendererBackupKeys(): string[] {
  return [...ALLOWED_RENDERER_KEYS];
}
