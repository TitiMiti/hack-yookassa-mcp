/* Chatwoot v4.20.3 adapter. Use the native router, composer and send button:
 * no Vue internals, separate conversation API or duplicate delivery path.
 */
(() => {
  if (!location.pathname.startsWith('/widget')) return;
  const topics = window.ESSE_SUPPORT_TOPICS;
  if (!topics) return;
  const parentOrigin = document.referrer ? new URL(document.referrer).origin : location.origin;
  let busy = false;
  let ready = false;

  async function choose(id) {
    const topic = topics.find(item => item.id === id);
    if (!topic || busy) return;
    busy = true;
    try {
      location.hash = '/messages';
      const input = await waitFor(() => document.querySelector('#chat-input'));
      input.focus();
      // Preserve any draft the guest has already written.
      if (!topic.message || input.value.trim()) return;
      input.value = topic.message;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const send = await waitFor(() => document.querySelector('footer button[type="submit"]'));
      send.click();
    } catch {
      const notice = document.querySelector('#esse-topic-notice');
      if (notice) notice.textContent = 'Не удалось открыть диалог. Попробуйте ещё раз или обновите страницу.';
    } finally {
      busy = false;
    }
  }

  function waitFor(find) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const check = () => {
        const element = find();
        if (element) return resolve(element);
        if (Date.now() - started > 10000) return reject(new Error('Widget not ready'));
        setTimeout(check, 50);
      };
      check();
    });
  }

  function enhance() {
    // TeamAvailability's start/continue button has this icon in the pinned image.
    const start = document.querySelector('button > .i-lucide-chevron-right')?.parentElement;
    if (start && !start.parentElement.hasAttribute('data-esse-topics')) {
      const card = start.parentElement;
      card.setAttribute('data-esse-topics', '');
      card.firstElementChild.setAttribute('data-esse-availability', '');
      const intro = document.createElement('p');
      intro.id = 'esse-topic-notice';
      intro.textContent = 'Выберите тему — помощник поможет разобраться. Если потребуется, подключим сотрудника.';
      const choices = document.createElement('div');
      choices.className = 'esse-topic-options';
      for (const topic of topics) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = topic.label;
        button.dataset.topic = topic.id;
        button.addEventListener('click', () => { void choose(topic.id); });
        choices.append(button);
      }
      card.insertBefore(intro, start);
      card.insertBefore(choices, start);
    }
    if (!ready && (start || document.querySelector('#chat-input'))) {
      ready = true;
      window.parent.postMessage({ type: 'esse:support-ready' }, parentOrigin);
    }
  }

  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== parentOrigin) return;
    if (event.data?.type === 'esse:support-topic') void choose(event.data.topic);
  });
  // Vue replaces the home card when navigating back; reattach only when needed.
  const observer = new MutationObserver(enhance);
  observer.observe(document.querySelector('#app'), { childList: true, subtree: true });
  enhance();
})();