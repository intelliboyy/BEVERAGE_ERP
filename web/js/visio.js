import { h, api, state, registerCommand } from './ui.js';

let activePanel;
const ROLE_SUGGESTIONS = {
  finance_head: ['Where should I cut spend next quarter?', 'Which customers should we chase first?'],
  managing_director: ['What are my top 3 risks this month?', 'Where is margin leaking?']
};
const suggestions = () => [...(state.me?.user?.roles || []).flatMap(role => ROLE_SUGGESTIONS[role.key] || []), ...baseSuggestions];
const baseSuggestions = ['What was revenue in the last 14 days and which product led?', 'Which approvals are waiting for me above \u20b91 lakh?', 'Any quality holds or open deviations right now?', 'How did production attainment look this month by line?'];
const historyKey = () => `visio.history.${state.me?.user?.id || 'unknown'}`;
const readHistory = () => { try { const value = JSON.parse(localStorage.getItem(historyKey()) || '[]'); return Array.isArray(value) ? value.filter(session => session && Array.isArray(session.turns)).slice(0, 20) : []; } catch { return []; } };
const writeHistory = sessions => { try { localStorage.setItem(historyKey(), JSON.stringify(sessions.slice(0, 20))); } catch {} };
const newSession = () => ({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, title: 'New chat', createdAt: new Date().toISOString(), turns: [] });
const titleFor = question => question.replace(/\s+/g, ' ').trim().slice(0, 80) || 'New chat';
const relativeDate = value => { const days = Math.floor((Date.now() - new Date(value).getTime()) / 86400000); return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days}d ago`; };

export function openVisio(seed = '') {
  if (!state.me?.can?.visio) return null;
  if (activePanel) { activePanel.close(); return null; }
  let sessions = readHistory(), session = newSession(), minimized = false, maximized = false, libraryMode = false, docs = [], selectedDocs = [];
  const panel = h('section', { class: 'visio-panel', role: 'dialog', 'aria-label': 'Ask Visio' });
  const body = h('div', { class: 'visio-panel-body' });
  const question = h('textarea', { class: 'visio-question', rows: 3, maxlength: 500, placeholder: 'Ask about company reports\u2026', 'aria-label': 'Question for Visio', value: seed });
  const status = h('p', { class: 'visio-status mute' }, 'Answers are grounded in reports you can access.');
  const result = h('div', { class: 'visio-result', hidden: true });
  const docChips = h('div', { class: 'visio-doc-chips' });
  const history = h('div', { class: 'visio-history' });
  const ask = h('button', { class: 'btn pri', type: 'button' }, 'Ask');
  const suggestionBox = h('div', { class: 'visio-suggestions' }, suggestions().map(text => h('button', { class: 'visio-suggestion', type: 'button', onclick: () => { question.value = text; question.focus(); } }, text)));
  const content = h('div', { class: 'visio-chat' }, docChips, question, suggestionBox, status, result);
  const closeButton = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close Visio' }, '\u00d7');
  const paneLabel = h('b', {}, 'History');
  const resetComposer = () => { question.value = ''; result.hidden = true; status.textContent = 'Answers are grounded in reports you can access.'; };
  const loadDocs = async () => { const value = await api('/visio/docs'); return Array.isArray(value) ? value : []; };
  const drawHistory = () => history.replaceChildren(...sessions.map(item => h('button', { class: `visio-history-item${item.id === session.id ? ' active' : ''}`, type: 'button', onclick: () => { session = item; resetComposer(); draw(); } }, h('span', {}, item.title || 'New chat'), h('small', {}, relativeDate(item.createdAt)))));
  const drawLibrary = () => { docChips.replaceChildren(...selectedDocs.map(id => { const doc = docs.find(item => item.id === id); return doc ? h('span', { class: 'chip' }, doc.name, h('button', { type: 'button', 'aria-label': `Remove ${doc.name}`, onclick: () => { selectedDocs = selectedDocs.filter(value => value !== id); drawLibrary(); } }, '\u00d7')) : null; })); history.replaceChildren(h('label', { class: 'visio-library-upload' }, 'Upload', h('input', { type: 'file', accept: '.txt,.md,.csv', onchange: async event => { const file = event.target.files[0]; if (!file) return; status.textContent = 'Uploading document...'; try { await api(`/visio/docs?name=${encodeURIComponent(file.name)}`, { method: 'POST', raw: await file.arrayBuffer() }); docs = await loadDocs(); status.textContent = 'Document uploaded.'; drawLibrary(); } catch (error) { status.textContent = error.message; } finally { event.target.value = ''; } } })), ...docs.map(doc => h('div', { class: 'visio-doc' }, h('label', {}, h('input', { type: 'checkbox', checked: selectedDocs.includes(doc.id), onchange: event => { selectedDocs = event.target.checked ? [...selectedDocs, doc.id] : selectedDocs.filter(id => id !== doc.id); drawLibrary(); } }), h('span', {}, doc.name, h('small', {}, `${Math.ceil(doc.size / 1024)} KB \u00b7 ${relativeDate(doc.created_at)}`))), h('button', { class: 'icon-btn', type: 'button', 'aria-label': `Delete ${doc.name}`, onclick: async () => { try { await api(`/visio/docs/${doc.id}`, { method: 'DELETE' }); selectedDocs = selectedDocs.filter(id => id !== doc.id); docs = docs.filter(item => item.id !== doc.id); drawLibrary(); } catch (error) { status.textContent = error.message; } } }, '\u00d7')))); };
  const libraryButton = h('button', { class: 'btn', type: 'button', onclick: async () => { libraryMode = !libraryMode; if (libraryMode) { docs = await loadDocs(); drawLibrary(); } else drawHistory(); paneLabel.textContent = libraryMode ? 'Library' : 'History'; libraryButton.textContent = libraryMode ? 'History' : 'Library'; } }, 'Library');
  const maximizeButton = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Maximize Visio', title: 'Maximize Visio', onclick: () => { maximized = !maximized; panel.classList.toggle('is-maximized', maximized); maximizeButton.setAttribute('aria-label', maximized ? 'Restore Visio' : 'Maximize Visio'); maximizeButton.title = maximized ? 'Restore Visio' : 'Maximize Visio'; } }, '\u25a1');
  const header = h('div', { class: 'visio-panel-head' }, h('h2', {}, 'Ask Visio'), h('div', { class: 'visio-panel-tools' }, libraryButton, h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Minimize Visio', onclick: () => { minimized = !minimized; panel.classList.toggle('is-minimized', minimized); } }, '\u2212'), maximizeButton, closeButton));
  const pane = h('aside', { class: 'visio-history-pane' }, h('div', { class: 'visio-history-head' }, paneLabel, h('button', { class: 'btn', type: 'button', onclick: () => { session = newSession(); resetComposer(); draw(); question.focus(); } }, 'New chat')), history);
  panel.append(header, h('div', { class: 'visio-panel-main' }, pane, body));
  const close = () => { removeEventListener('keydown', onKey); panel.remove(); activePanel = null; };
  const onKey = event => { if (event.key === 'Escape') close(); };
  closeButton.onclick = close;
  const render = data => { const byId = new Map((Array.isArray(data.sources) ? data.sources : []).map(source => [source.id, source])); const parts = String(data.answer || '').split(/(\[(?:F|D)\d+\])/g); result.replaceChildren(h('div', { class: 'visio-answer' }, parts.map(part => { const source = byId.get(part.slice(1, -1)); return source ? h('a', { class: 'visio-citation', href: source.href || '#' }, part) : part; })), h('div', { class: 'visio-meta' }, h('span', { class: `chip visio-confidence ${data.confidence || 'low'}` }, `${data.confidence || 'low'} confidence`), Array.isArray(data.missing) && data.missing.length ? h('small', { class: 'mute' }, data.missing.join(' \u00b7 ')) : null)); result.hidden = false; };
  const renderTurn = turn => h('div', { class: 'visio-turn' }, h('b', {}, turn.q), h('div', { class: 'visio-answer' }, turn.answer), turn.citations?.length ? h('small', { class: 'visio-citations mute' }, `Citations: ${turn.citations.join(', ')}`) : null);
  const draw = () => { suggestionBox.hidden = session.turns.length > 0; body.replaceChildren(...session.turns.map(renderTurn), content, h('div', { class: 'visio-panel-actions' }, ask)); drawHistory(); };
  ask.onclick = async () => { const text = question.value.trim(); if (!text) return question.focus(); ask.disabled = true; ask.classList.add('busy'); status.textContent = 'Visio is checking the reports\u2026'; result.hidden = true; try { const data = await api('/visio/ask', { method: 'POST', body: { question: text, doc_ids: selectedDocs } }); render(data); session.title = titleFor(text); session.turns.push({ q: text, answer: String(data.answer || ''), citations: Array.isArray(data.citations) ? data.citations : [] }); sessions = [session, ...sessions.filter(item => item.id !== session.id)].slice(0, 20); writeHistory(sessions); status.textContent = 'Grounded in your visible reports.'; drawHistory(); } catch (error) { status.textContent = error.status === 503 ? 'Visio is offline.' : error.message; result.hidden = true; } finally { ask.disabled = false; ask.classList.remove('busy'); } };
  question.addEventListener('keydown', event => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') ask.click(); });
  document.body.append(panel); addEventListener('keydown', onKey); activePanel = { close }; draw();
  return panel;
}

export const visioButton = () => state.me?.can?.visio ? h('button', { class: 'visio-toolbar-btn', type: 'button', onclick: () => openVisio(), title: 'Ask Visio' }, 'Ask Visio') : null;
registerCommand({ label: 'Ask Visio\u2026', show: () => Boolean(state.me?.can?.visio), run: () => openVisio() });
