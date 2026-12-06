let key = sessionStorage.getItem('esse_staff_key') || '', selected = null;
const error = document.querySelector('#error');
document.querySelector('#key').value = key;
async function api(url, data) {
  const r = await fetch('/api/staff/' + url, { method: data ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + key, ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
  const d = await r.json(); if (!r.ok) throw Error(d.error || 'Не удалось выполнить запрос'); return d;
}
function el(tag, text, cls) { const n = document.createElement(tag); n.textContent = text; if (cls) n.className = cls; return n; }
async function refresh() {
  if (!key) return;
  try {
    const d = await api('overview'); error.textContent = '';
    document.querySelector('#stats').textContent = `Обращений: ${d.cases.length} · Вызовов LLM: ${d.usage.calls} · Расход с резервами: ${(d.usage.cost_kop / 100).toFixed(2)} ₽ · ESSE: ${d.integrations.esse} (${d.integrations.bookings} броней) · MCP: ${d.integrations.mcp} · LLM: ${d.integrations.llm.state} (${d.integrations.llm.httpStatus}) · Очередь: ${(d.queue ?? []).map(q => q.status+': '+q.n).join(', ')} · ${d.model}`;
    const list = document.querySelector('#cases'); list.replaceChildren();
    for (const c of d.cases) {
      const b = el('div', '', 'case' + (selected === c.id ? ' selected' : '')); b.tabIndex = 0;
      b.append(el('strong', c.id.slice(0, 8) + ' · ' + (c.mode === 'human' ? 'Сотрудник' : 'Бот')), el('p', c.last_message?.slice(0, 130) || 'Новое обращение'), el('p', new Date(c.updated_at).toLocaleString('ru-RU') + ` · Заявок: ${c.requests}`));
      b.addEventListener('click', () => show(c.id)); b.addEventListener('keydown', e => { if (e.key === 'Enter') show(c.id); }); list.append(b);
    }
  } catch (e) { error.textContent = e.message; }
}
async function show(id) {
  selected = id;
  try {
    const d = await api('cases/' + id), root = document.querySelector('#detail'); root.replaceChildren(el('h3', 'Обращение ' + id.slice(0, 8)));
    const buttons = el('div', '', 'staff-toolbar');
    for (const [mode, label] of [['human', 'Забрать диалог'], ['bot', 'Вернуть боту']]) {
      const b = el('button', label); b.onclick = async () => { try { await api('cases/' + id + '/mode', { mode }); await refresh(); await show(id); } catch (e) { error.textContent = e.message; } }; buttons.append(b);
    }
    root.append(buttons, el('h3', 'Переписка'));
    if (d.case?.chat_url) {
      const link = el('a','Открыть диалог в Chatwoot ↗'); link.href = d.case.chat_url; link.target = '_blank'; link.rel = 'noopener'; root.append(link);
    }
    for (const m of d.messages) root.append(el('p', ({ user: 'Клиент', assistant: 'Бот', staff: 'Сотрудник' }[m.role] || m.role) + ': ' + m.content));
    const text = el('textarea', ''); text.placeholder = 'Ответить клиенту после захвата диалога'; text.maxLength = 2000; text.setAttribute('aria-label', 'Ответ сотрудника');
    const send = el('button', 'Отправить'); send.onclick = async () => { if (!text.value.trim()) return; send.disabled = true; try { await api('cases/' + id + '/reply', { text: text.value.trim(), client_id: crypto.randomUUID() }); await show(id); } catch (e) { error.textContent = e.message; send.disabled = false; } };
    if (d.case?.channel !== 'chatwoot') root.append(text, send);
    root.append(el('h3', 'Заявки и проверенные факты'));
    for (const r of d.requests) root.append(el('pre', JSON.stringify({ type: r.type, status: r.status, result: r.result }, null, 2)));
    root.append(el('h3','Операции'));
    for (const o of d.operations ?? []) root.append(el('pre',JSON.stringify({kind:o.kind,status:o.status,result:o.result},null,2)));
    root.append(el('h3', 'Журнал'));
    for (const a of d.audit_log) root.append(el('pre', `${a.created_at} ${a.action}\n${JSON.stringify(a.detail)}`));
    root.append(el('h3', 'Вызовы модели'));
    for (const c of d.llm_calls) root.append(el('pre', `${c.model} · ${c.status} · ${c.input_tokens} / ${c.output_tokens} токенов · ${(c.cost_kop / 100).toFixed(4)} ₽`));
    await refresh();
  } catch (e) { error.textContent = e.message; }
}
document.querySelector('#login').onclick = () => { key = document.querySelector('#key').value.trim(); sessionStorage.setItem('esse_staff_key', key); refresh(); };
document.querySelector('#logout').onclick = () => { sessionStorage.removeItem('esse_staff_key'); key = ''; document.querySelector('#key').value = ''; document.querySelector('#cases').replaceChildren(); document.querySelector('#detail').textContent = 'Вы вышли'; document.querySelector('#stats').textContent = 'Введите ключ сотрудника'; };
refresh(); setInterval(refresh, 10000);