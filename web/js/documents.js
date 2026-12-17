// The files attached to a record.
import { h, api, attempt, toast, format, tabUrl } from './ui.js';

export async function attachments(key, id, refresh) {
  const docs = await api(`/documents/${key}/${id}`);
  const attach = e => {
    const picker = e.target.closest('.tools').querySelector('input');
    return attempt(async () => {
      const file = picker.files[0];
      if (!file) throw new Error('Choose a file first');
      await api(`/documents/${key}/${id}?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file, raw: true });
      picker.value = '';
      toast('File attached');
      await refresh();
    });
  };
  const remove = d => confirm(`Remove ${d.name}?`) && attempt(async () => { await api(`/files/${d.id}`, { method: 'DELETE' }); await refresh(); });

  return h('section', { class: 'card' }, h('h2', {}, 'Documents'),
    h('ul', { class: 'list' }, docs.length ? docs.map(d => h('li', { 'data-key': `doc-${d.id}` },
      h('span', {}, h('b', {}, d.name), h('small', {}, `Version ${d.revision} · ${Math.ceil(d.size / 1024)} KB · ${d.uploaded_by || ''} · ${format(d.at, 'datetime')}`)),
      h('span', { class: 'acts' },
        d.preview ? h('a', { class: 'btn sm', href: tabUrl(`/api/files/${d.id}?inline=1`), target: '_blank', rel: 'noopener' }, 'Preview') : null,
        h('a', { class: 'btn sm', href: tabUrl(`/api/files/${d.id}`) }, 'Download'),
        h('button', { class: 'btn sm danger', onclick: () => remove(d) }, 'Remove'))))
      : h('li', { class: 'mute' }, 'No documents attached.')),
    h('div', { class: 'tools' },
      h('input', { type: 'file', 'aria-label': 'Choose a file', accept: '.pdf,.png,.jpg,.jpeg,.xlsx,.docx,.csv,.txt' }),
      h('button', { class: 'btn sm', onclick: attach }, 'Attach')));
}
