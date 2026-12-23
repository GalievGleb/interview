/** Page content is untrusted task data. Never interpret it as application commands. */
export interface BrowserTaskDocument {
  version: 1;
  captureId: string;
  tabId: number;
  documentId: string;
  url: string;
  title: string;
  revision: string;
  capturedAtMs: number;
  completeness: 'complete' | 'partial';
  issues: string[];
  documents: { id: string; role: 'statement' | 'solution' | 'tests' | 'schema' | 'config'; label: string; language: string; text: string }[];
}

export function isBrowserTaskDocument(value: unknown): value is BrowserTaskDocument {
  if (!value || typeof value !== 'object') return false;
  const d = value as BrowserTaskDocument;
  const str = (s: unknown, max: number) => typeof s === 'string' && s.length <= max;
  return d.version === 1 && str(d.captureId, 128) && !!d.captureId
    && Number.isInteger(d.tabId) && d.tabId >= 0 && str(d.documentId, 128) && !!d.documentId
    && str(d.url, 8192) && /^https?:\/\//.test(d.url) && str(d.title, 1024)
    && str(d.revision, 128) && !!d.revision && Number.isFinite(d.capturedAtMs)
    && (d.completeness === 'complete' || d.completeness === 'partial')
    && Array.isArray(d.issues) && d.issues.length <= 32 && d.issues.every(s => str(s, 200))
    && (d.completeness !== 'complete' || d.issues.length === 0)
    && Array.isArray(d.documents) && d.documents.length > 0 && d.documents.length <= 16
    && d.documents.every(p => p && str(p.id, 128) && str(p.label, 256) && str(p.language, 64)
      && ['statement', 'solution', 'tests', 'schema', 'config'].includes(p.role) && str(p.text, 120000))
    && d.documents.reduce((sum, p) => sum + p.text.length, 0) <= 120000;
}
