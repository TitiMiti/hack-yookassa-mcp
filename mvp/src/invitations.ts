export type ClubInvitation = {
  status: 'collecting' | 'ready';
  contact?: { kind: 'email' | 'phone'; value: string };
  city?: 'Москва' | 'Ростов-на-Дону';
  guests?: 1 | 2;
};
export type InvitationTurn = { invitation?: ClubInvitation; reply: string; handoff: boolean };

const trigger = /^(?:я\s+)?хочу\s+в\s+клуб(?=$|[\s,.!?…])/iu;
const staffRequest = /^(?:пожалуйста[, ]*)?(?:(?:нужен|позовите|дайте|хочу|можно|подключите|пригласите)\s+)?(?:оператор[а]?|сотрудник[а]?|человек[а]?)(?:\s+пожалуйста)?[.!?]?$/iu;

function contact(text: string): ClubInvitation['contact'] {
  const email = text.match(/[\w.+-]+@[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*\.[a-z]{2,}/iu)?.[0];
  if (email && email.length <= 254) return { kind: 'email', value: email.toLowerCase() };
  const phone = text.match(/\+?\d[\d ()-]{8,}\d/u)?.[0].replace(/\D/g, '');
  if (!phone || phone.length < 10 || phone.length > 15) return;
  const normalized = phone.length === 10 ? '7' + phone : phone.length === 11 && phone[0] === '8' ? '7' + phone.slice(1) : phone;
  return { kind: 'phone', value: '+' + normalized };
}

/** An explicit presentation invitation, handled without the LLM or order APIs.
 * Collection is private to the case; the normal service's takeover guard still applies.
 */
export function invitationTurn(previous: ClubInvitation | undefined, input: string): InvitationTurn | null {
  const text = input.trim().toLowerCase().replace(/ё/g, 'е');
  const started = trigger.test(text);
  if (staffRequest.test(text)) return null; // Existing immediate staff handoff wins.
  if (!started && !previous) return null;
  if (/^(?:отмена|отменить|не надо|передумал[аи]?|вернуться к билетам)[.!]?$/u.test(text)) {
    return { reply: 'Хорошо, заявку на пригласительный не отправляем. С чем помочь?', handoff: false };
  }
  const invitation: ClubInvitation = { status: 'collecting', ...previous };
  const foundContact = contact(input);
  if (foundContact) invitation.contact = foundContact;
  // Do not mistake a phone digit for the number of guests.
  const words = text.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/giu, ' ').replace(/\+?\d[\d ()-]{8,}\d/gu, ' ');
  const moscow = /москв/u.test(words) || /(?:^|\s)мск(?:\s|$)/u.test(words);
  const rostov = /ростов|(?:^|\s)рнд(?:\s|$)/u.test(words);
  if (moscow !== rostov) invitation.city = moscow ? 'Москва' : 'Ростов-на-Дону';
  const tokens = new Set(words.match(/[\p{L}]+|\d+/gu) ?? []);
  const two = ['2', 'двоих', 'двое', 'вдвоем', 'парой'].some(word => tokens.has(word))
    || /с (?:другом|подругой|девушкой|парнем|мужем|женой)(?!\p{L})/u.test(words);
  const one = ['1', 'одного', 'одному', 'одна', 'один'].some(word => tokens.has(word)) || /только (?:я|себя)(?!\p{L})/u.test(words);
  if (one !== two) invitation.guests = two ? 2 : 1;

  if (!invitation.contact) return {
    invitation, handoff: false,
    reply: 'Будем рады видеть вас в ЭССЕ! Оставьте email или телефон для связи — сотрудник поможет выбрать концерт и оформить пригласительный на одного или двоих.',
  };
  if (!invitation.city) return { invitation, handoff: false, reply: 'Спасибо! В какой клуб хотите прийти — в Москве или Ростове-на-Дону?' };
  if (!invitation.guests) return { invitation, handoff: false, reply: 'Пригласительный нужен на одного или на двоих?' };
  invitation.status = 'ready';
  const programmeUrl = invitation.city === 'Москва' ? 'https://jazzesse.ru/#afisha' : 'https://essedon.ru/';
  return {
    invitation, handoff: true,
    reply: `Заявка на пригласительный ${invitation.guests === 2 ? 'на двоих' : 'на одного'} записана. Город: ${invitation.city}. Сотрудник клуба свяжется с вами по указанному контакту, чтобы выбрать концерт и оформить приглашение.\n\nА пока можете изучить нашу программу и выбрать, что вам по душе:\n${programmeUrl}`,
  };
}