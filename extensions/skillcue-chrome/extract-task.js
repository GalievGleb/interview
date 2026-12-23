/** Self-contained MAIN-world function. Called only by an explicit native capture. */
export async function extractTask(options = {}) {
  const leaseKey = '__skillCueTaskCaptureLeaseV1';
  const phase = options.phase || 'snapshot';
  if (phase === 'release') {
    if (globalThis[leaseKey]?.id === options.leaseId) globalThis[leaseKey].cleanup();
    return { released: true };
  }
  // Eligibility precedes all pane queries, model lookup and text getters, including delayed dispatch.
  const eligible = () => document.visibilityState === 'visible' && document.hasFocus()
    && (!options.expectedUrl || location.href === options.expectedUrl);
  if (!eligible()) throw new Error('TASK_DOCUMENT_NOT_FOREGROUND');
  let monitor = null;
  if (phase === 'arm') {
    globalThis[leaseKey]?.cleanup();
    const disposers = [];
    monitor = { id: options.leaseId, changes: 0, editors: new WeakSet(), panes: new WeakSet(),
      bump() { this.changes++; },
      assert() { if (globalThis[leaseKey] !== this || this.changes || !eligible()) throw new Error('TASK_CAPTURE_CHANGED'); },
      cleanup() { for (const dispose of disposers.splice(0)) { try { dispose(); } catch { /* Continue releasing other subscriptions. */ } } if (globalThis[leaseKey] === this) delete globalThis[leaseKey]; },
      keep(dispose) { disposers.push(dispose); },
    };
    globalThis[leaseKey] = monitor;
    const bump = () => monitor.bump();
    for (const [target, event] of [[window, 'blur'], [window, 'pagehide'], [window, 'popstate'], [window, 'hashchange'], [document, 'visibilitychange']]) {
      target.addEventListener(event, bump); monitor.keep(() => target.removeEventListener(event, bump));
    }
    const timer = setTimeout(() => monitor.cleanup(), 10000); monitor.keep(() => clearTimeout(timer));
    return { armed: true };
  } else if (phase === 'capture' || phase === 'validate') {
    monitor = globalThis[leaseKey];
    if (!monitor || monitor.id !== options.leaseId) throw new Error('TASK_CAPTURE_EXPIRED');
    monitor.assert();
  }
  const issues = new Set();
  const documents = [];
  const identities = [];
  const fullRevisionParts = [];
  const stateKey = '__skillCueTaskEditorIdentityV1';
  const state = globalThis[stateKey] || (globalThis[stateKey] = { ids: new WeakMap(), next: 1 });
  const identity = object => { if (!state.ids.has(object)) state.ids.set(object, state.next++); return state.ids.get(object); };
  const visible = element => {
    if (!element?.isConnected || !element.getClientRects().length) return false;
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (node.hidden || node.getAttribute('aria-hidden') === 'true' || style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  };
  const roleFor = label => {
    label = String(label).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ').trim();
    if (/^(sample\s+tests?|tests?|test\s+cases|fixture|тест|пример)/i.test(label)) return 'tests';
    if (/^(schema|database\s+schema|схем)/i.test(label)) return 'schema';
    if (/^(config|yaml|конфиг)/i.test(label)) return 'config';
    if (/^(solution|answer|code(?:\s|$)|решени|редактор)/i.test(label)) return 'solution';
    if (/^(statement|description|instruction|condition|task(?:\s|$)|question\s+content|problem\s+statement|услови|задани)/i.test(label)) return 'statement';
    return null;
  };
  const editorSelector = '.CodeMirror,.ace_editor,.monaco-editor';
  const headingSelector = 'h1,h2,h3,h4,h5,h6,[role="heading"]';
  // Inspect structural labels, never body text. Limits fail partial rather than silently omitting candidates.
  const candidates = [...document.querySelectorAll('section,article,div,[role="tabpanel"],[data-task-role]')];
  if (candidates.length > 4096) issues.add('Слишком много структурных областей страницы');
  const panes = [];
  for (const element of candidates.slice(0, 4096)) {
    if (!visible(element) || element.closest(`${editorSelector},nav,footer`)) continue;
    const heading = [...element.children].find(child => child.matches(headingSelector))
      || [...element.children].find(child => child.matches('header'))?.querySelector(headingSelector);
    const explicit = element.getAttribute('aria-label') || element.getAttribute('data-task-role');
    const semanticName = name => /^(description|instructions|condition|statement|question-content|problem-statement|task-description|schema|database-schema|config|yaml|challenge-body-html)$/.test(name);
    const semantic = semanticName(element.id) ? element.id : [...element.classList].find(name => /^(question-content|problem-statement|task-description|schema|database-schema|challenge-body-html)$/.test(name));
    const label = explicit || semantic || heading?.textContent?.trim() || '';
    const role = semantic === 'challenge-body-html' ? 'statement' : roleFor(label);
    if (['solution', 'tests'].includes(role) && !explicit && !heading && element.querySelector(editorSelector)) continue;
    if (role && label.length <= 256) panes.push({ element, label, role, namingHeading: heading?.textContent.trim() === label.trim() ? heading : null });
  }
  // A rendered graph's node text is available schema, but visual edges are not claimed as captured.
  for (const element of document.querySelectorAll('.react-flow__nodes')) {
    if (visible(element)) { panes.push({ element, label: 'Schema diagram nodes', role: 'schema' }); issues.add('Связи графической схемы не представлены текстом'); }
  }
  const attachedEditors = [...document.querySelectorAll(editorSelector)].filter(visible);
  const orphanEditors = new Map();
  if (attachedEditors.length > 64) issues.add('Слишком много открытых редакторов');
  for (const editor of attachedEditors.slice(0, 64)) {
    if (panes.some(pane => !pane.editorOnly && pane.element.contains(editor))) continue;
    let label = editor.getAttribute('aria-label') || '';
    // At most six ancestors and their immediate preceding header; never another editor or a whole page.
    for (let node = editor, depth = 0; !roleFor(label) && node && !node.matches('body,main,html') && depth < 6; node = node.parentElement, depth++) {
      const previous = node.previousElementSibling;
      if (!previous || previous.matches('input,textarea,select') || previous.querySelector(`${editorSelector},input,textarea,select`)) continue;
      const title = previous.textContent.trim();
      if (title.length <= 80 && roleFor(title)) label = title;
    }
    // Classification belongs to each root, even when several roots share an observed container.
    const descriptor = { label: label || 'Open editor', role: roleFor(label) || 'solution' };
    orphanEditors.set(editor, descriptor);
    if (panes.some(pane => pane.editorOnly && pane.element.contains(editor))) continue;
    const element = editor.parentElement && !editor.parentElement.matches('body,main,html') ? editor.parentElement : editor;
    // Orphan editor containers contribute models only, never adjacent prose or form values.
    panes.push({ element, ...descriptor, editorOnly: true });
  }
  if (panes.length > 256) { issues.add('Слишком много разделов задания'); panes.length = 256; }
  let total = 0;
  const add = (pane, text, language, source) => {
    fullRevisionParts.push([identity(source), pane.role, pane.label, text]);
    if (!text.trim()) { issues.add(`Пустой раздел: ${pane.label}`); return; }
    if (documents.length === 16) { issues.add('Загружено более 16 документов'); return; }
    const remaining = 120000 - total;
    if (text.length > remaining) { text = text.slice(0, remaining); issues.add('Текст превышает 120000 символов'); }
    if (!text) return;
    total += text.length;
    const id = String(identity(source));
    identities.push(id);
    documents.push({ id, role: pane.role, label: pane.label, language: String(language || '').slice(0, 64), text });
  };
  const consumed = new Set();
  const paneElements = new Set(panes.map(p => p.element));
  for (const pane of panes) {
    const owned = element => !panes.some(other => other !== pane && pane.element.contains(other.element) && other.element.contains(element));
    const editors = [ ...(pane.element.matches(editorSelector) ? [pane.element] : []), ...pane.element.querySelectorAll(editorSelector)].filter(el => visible(el) && owned(el) && (!pane.editorOnly || orphanEditors.has(el)));
    if (monitor && !monitor.panes.has(pane.element)) {
      monitor.panes.add(pane.element);
      const visibilityStyle = value => {
        const style = document.createElement('span').style;
        style.cssText = value || '';
        return ['display', 'visibility', 'content-visibility'].map(name => style.getPropertyValue(name)).join('|');
      };
      // Paint/caret/virtual-row mutations belong to editor rendering, not task prose.
      const observer = new MutationObserver(records => {
        if (records.some(record => {
          const target = record.target instanceof Element ? record.target : record.target.parentElement;
          if (target && !owned(target)) return false; // The nested pane owns its own prose/editor observer.
          const boundaryEditor = editors.find(editor => editor === target || editor.parentElement === target);
          if (record.type === 'attributes' && boundaryEditor) {
            // Model text is independent of editor font, cursor, decoration and geometry paint.
            // Preserve visibility transitions, including hide/restore in a single mutation batch.
            if (record.attributeName === 'hidden' || record.attributeName === 'aria-hidden') return true;
            if (record.attributeName === 'style') return !visible(boundaryEditor)
              || visibilityStyle(record.oldValue) !== visibilityStyle(target.getAttribute('style'));
            if (record.attributeName === 'class' && (target !== pane.element || pane.editorOnly)) {
              const editorClass = ['CodeMirror', 'ace_editor', 'monaco-editor'].find(name => boundaryEditor.classList.contains(name));
              return !visible(boundaryEditor) || (target === boundaryEditor
                && (!editorClass || !String(record.oldValue || '').split(/\s+/).includes(editorClass)));
            }
          }
          return !target?.closest('.CodeMirror, .ace_editor, .monaco-editor, input, textarea, select, script, style');
        })) monitor.bump();
      });
      observer.observe(pane.element, { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true, attributeFilter: ['hidden', 'aria-hidden', 'class', 'style'] });
      monitor.keep(() => observer.disconnect());
      for (let ancestor = pane.element.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const boundary = new MutationObserver(records => {
          if (records.some(record => record.type === 'attributes' || [...record.removedNodes].some(node => node === pane.element || node.contains(pane.element)))) monitor.bump();
        });
        boundary.observe(ancestor, { childList: true, attributes: true, attributeFilter: ['hidden', 'aria-hidden', 'class', 'style'] });
        monitor.keep(() => boundary.disconnect());
      }
    }
    const read = node => {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
      if (!(node instanceof Element) || !visible(node)
        || (node !== pane.element && paneElements.has(node))
        || node === pane.namingHeading
        || node.matches('.CodeMirror,.ace_editor,.monaco-editor,input,textarea,select,button,script,style,noscript,canvas,iframe,[contenteditable]')) return '';
      const text = [...node.childNodes].map(read).join('');
      return text + (/^(P|DIV|PRE|LI|BR|H[1-6])$/.test(node.tagName) || node.getAttribute('role') === 'heading' ? '\n' : '');
    };
    const prose = pane.editorOnly ? '' : read(pane.element);
    if (prose.trim()) add(pane, prose, pane.role === 'config' ? 'yaml' : '', pane.element);
    else if (!editors.length && !panes.some(other => other !== pane && pane.element.contains(other.element))) issues.add(`Пустой раздел: ${pane.label}`);
    for (const element of editors) {
      if (consumed.has(element)) continue;
      consumed.add(element);
      const editorPane = pane.editorOnly ? { ...pane, ...orphanEditors.get(element) }
        : pane.role === 'statement' ? { ...pane, role: roleFor(element.getAttribute('aria-label') || element.parentElement?.id || '') || 'solution' } : pane;
      const watch = (source, subscribe) => {
        if (!monitor || monitor.editors.has(source)) return;
        const dispose = subscribe(() => monitor.bump());
        if (typeof dispose !== 'function') throw new Error('unobservable editor');
        monitor.editors.add(source); monitor.keep(dispose);
      };
      try {
        if (element.CodeMirror?.getValue) {
          const editor = element.CodeMirror;
          watch(editor, bump => {
            if (typeof editor.on !== 'function' || typeof editor.off !== 'function') throw new Error('unobservable CodeMirror');
            const option = (_editor, name) => { if (name === 'mode') bump(); };
            editor.on('change', bump); editor.on('swapDoc', bump); editor.on('optionChange', option);
            return () => { editor.off('change', bump); editor.off('swapDoc', bump); editor.off('optionChange', option); };
          });
          identities.push(identity(element.CodeMirror));
          add(editorPane, element.CodeMirror.getValue(), element.CodeMirror.getOption('mode'), element.CodeMirror.getDoc());
        } else if (element.classList.contains('ace_editor') && (element.env?.editor || globalThis.ace?.edit)) {
          const editor = element.env?.editor || globalThis.ace.edit(element);
          if (editor.container !== element) throw new Error('unattached Ace');
          const session = editor.getSession();
          watch(editor, bump => {
            if (typeof editor.on !== 'function' || typeof editor.off !== 'function' || typeof session.on !== 'function' || typeof session.off !== 'function') throw new Error('unobservable Ace');
            editor.on('changeSession', bump); session.on('change', bump); session.on('changeMode', bump);
            return () => { editor.off('changeSession', bump); session.off('change', bump); session.off('changeMode', bump); };
          });
          identities.push(identity(editor));
          add(editorPane, editor.getValue(), session.getMode()?.$id || '', session);
        } else if (element.classList.contains('monaco-editor') && globalThis.monaco?.editor?.getEditors) {
          const editor = globalThis.monaco.editor.getEditors().find(e => e.getDomNode() === element);
          const model = editor?.getModel();
          if (!model) throw new Error('unavailable');
          watch(editor, bump => {
            if (typeof editor.onDidChangeModel !== 'function' || typeof model.onDidChangeContent !== 'function' || typeof model.onDidChangeLanguage !== 'function') throw new Error('unobservable Monaco');
            const a = editor.onDidChangeModel(bump), b = model.onDidChangeContent(bump), c = model.onDidChangeLanguage(bump);
            return () => { a.dispose(); b.dispose(); c.dispose(); };
          });
          identities.push(identity(editor));
          identities.push(`monaco:${model.getVersionId()}`);
          add(editorPane, model.getValue(), model.getLanguageId(), model);
        } else throw new Error('unsupported');
      } catch { issues.add(`Недоступен полный редактор: ${pane.label}`); }
    }
    if ([...pane.element.querySelectorAll('canvas, iframe, [contenteditable="true"]')].some(el => owned(el) && visible(el) && !editors.some(editor => editor.contains(el)))) issues.add(`Неподдерживаемая область: ${pane.label}`);
  }
  if (!documents.length) issues.add('Не найдены доступные разделы задания');
  if (!documents.some(d => d.role === 'statement')) issues.add('Не найдено полное условие');
  if ([...document.querySelectorAll('iframe')].some(visible)) issues.add('Содержимое вложенных страниц недоступно');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ fullRevisionParts, identities, issues: [...issues] })));
  const revision = [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, '0')).join('');
  monitor?.assert();
  if (phase === 'validate') monitor.cleanup();
  return { documents, revision, issues: [...issues].slice(0, 32).map(issue => issue.slice(0, 200)), completeness: issues.size ? 'partial' : 'complete', url: location.href, title: document.title.slice(0, 1024) };
}
