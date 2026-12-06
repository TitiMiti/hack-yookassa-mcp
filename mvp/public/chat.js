const thread = document.querySelector('#thread');
const form = document.querySelector('#chat-form');
const input = document.querySelector('#message');
const send = document.querySelector('#send');
const status = document.querySelector('#status');
let last = '', busy = false;
function bubble(role, text) {
  const b = document.createElement('div'); b.className = 'bubble ' + role;
  const name = document.createElement('small'); name.textContent = role === 'user' ? 'Вы' : role === 'staff' ? 'Сотрудник ЭССЕ' : 'Помощник ЭССЕ';
  const t = document.createElement('span'); t.textContent = text; b.append(name, t); thread.append(b);
}
async function load() {
  try {
    const r = await fetch('/api/session'); if (!r.ok) throw Error(); const s = await r.json();
    document.querySelector('#mode').textContent = s.mode === 'human' ? 'Заявка в очереди сотрудника' : 'Тестовый помощник · GigaChat';
    const serialized = JSON.stringify(s.messages);
    if (serialized !== last) {
      last = serialized; const nearBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 100;
      thread.replaceChildren();
      bubble('assistant', 'Здравствуйте! Помогу с билетами ЭССЕ. Что случилось? На этом стенде используйте только тестовые заказы DEVY.');
      for (const m of s.messages) bubble(m.role, m.content);
      if (nearBottom || busy) thread.scrollTop = thread.scrollHeight;
    }
  } catch { status.textContent = 'Нет связи с сервером. Пробуем подключиться…'; }
}
input.addEventListener('input', () => document.querySelector('#counter').textContent = input.value.length + ' / 2000');
form.addEventListener('submit', async e => {
  e.preventDefault(); const text = input.value.trim(); if (!text || busy) return;
  busy = true; send.disabled = true; status.textContent = 'Помощник проверяет запрос…';
  try {
    const r = await fetch('/api/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, client_id: crypto.randomUUID() }) });
    const d = await r.json(); if (!r.ok) throw Error(d.error || 'Ошибка сервера');
    input.value = ''; input.dispatchEvent(new Event('input'));
    status.textContent = d.mode === 'human' ? 'Сообщение сохранено для сотрудника' : 'Ответ получен';
  } catch (e) { status.textContent = e.message; }
  await load(); busy = false; send.disabled = false; input.focus();
});
input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
for (const b of document.querySelectorAll('[data-text]')) b.addEventListener('click', () => { input.value = b.dataset.text; form.requestSubmit(); });
load(); setInterval(load, 3000);