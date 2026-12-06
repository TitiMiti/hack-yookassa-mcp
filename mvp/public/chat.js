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
    document.querySelector('#mode').textContent = s.mode === 'human' ? 'Заявка в очереди сотрудника' : 'Помощник по билетам';
    const serialized = JSON.stringify(s.messages);
    if (serialized !== last) {
      last = serialized; const nearBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 100;
      thread.replaceChildren();
      bubble('assistant', 'Здравствуйте! Помогу с билетами ЭССЕ. Что случилось?');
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
    status.textContent = d.mode === 'human' ? 'Сообщение сохранено для сотрудника' : d.pending ? 'Сообщение сохранено, помощник готовит ответ' : 'Ответ получен';
  } catch (e) { status.textContent = e.message; }
  await load(); busy = false; send.disabled = false; input.focus();
});
input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
function renderTopics(select) {
  const suggestions = document.querySelector('.suggestions');
  suggestions.replaceChildren();
  for (const topic of window.ESSE_SUPPORT_TOPICS) {
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = topic.label; button.dataset.topic = topic.id;
    button.addEventListener('click', () => select(topic));
    suggestions.append(button);
  }
}
renderTopics(topic => {
  if (!input.value.trim() && topic.message) { input.value = topic.message; form.requestSubmit(); }
  else input.focus();
});
async function initialize() {
  try {
    const r = await fetch('/api/widget-config');
    const config = await r.json();
    if (config.enabled && !new URLSearchParams(location.search).has('legacy')) {
      form.hidden = true;
      form.style.display = 'none';
      document.querySelector('.chat-bottom').hidden = true;
      bubble('assistant','Здравствуйте! Помогу с билетами ЭССЕ. Выберите тему или напишите свой вопрос. Если потребуется, подключим сотрудника.');
      let pendingTopic = null, widgetReady = false;
      const widgetOrigin = new URL(config.baseUrl).origin;
      function sendTopic() {
        const frame = document.querySelector('#chatwoot_live_chat_widget');
        if (widgetReady && pendingTopic && frame?.contentWindow) {
          frame.contentWindow.postMessage({ type: 'esse:support-topic', topic: pendingTopic }, widgetOrigin);
          pendingTopic = null;
        }
      }
      window.addEventListener('message', event => {
        const frame = document.querySelector('#chatwoot_live_chat_widget');
        if (event.origin !== widgetOrigin || event.source !== frame?.contentWindow) return;
        if (event.data?.type === 'esse:support-ready') { widgetReady = true; sendTopic(); }
      });
      renderTopics(topic => {
        pendingTopic = topic.id;
        window.$chatwoot?.toggle('open');
        sendTopic();
      });
      const buttons = [...document.querySelectorAll('.suggestions button')];
      buttons.forEach(button => { button.disabled = true; });
      const open = document.createElement('button');
      open.textContent = 'Начать разговор'; open.className = 'open-chat'; open.disabled = true;
      document.querySelector('.suggestions').append(open);
      open.addEventListener('click',() => window.$chatwoot?.toggle('open'));
      window.chatwootSettings = { hideMessageBubble:true,locale:'ru',position:'right',useBrowserLanguage:false };
      window.addEventListener('chatwoot:ready',() => {
        open.disabled = false; buttons.forEach(button => { button.disabled = false; });
      });
      const sdk = document.createElement('script'); sdk.src = config.baseUrl + '/packs/js/sdk.js'; sdk.async = true;
      sdk.onload = () => window.chatwootSDK.run({websiteToken:config.websiteToken,baseUrl:config.baseUrl});
      sdk.onerror = () => { open.textContent = 'Не удалось открыть чат. Обновите страницу.'; };
      document.head.append(sdk);
      return;
    }
  } catch { /* The local conversation remains available if widget configuration is unavailable. */ }
  load(); setInterval(load, 3000);
}
initialize();