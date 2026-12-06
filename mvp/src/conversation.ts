import { createHmac } from 'node:crypto';
import { normalizeContact, safeModelText } from './policy.js';
import type { ClubInvitation } from './invitations.js';

export type SearchRef = { ref: string; hash: string; kind: 'email' | 'phone' | 'code' | 'payment' };
export type CaseContext = { searches?: SearchRef[]; event_hint?: string; event_date?: string; last_order_ref?: string; off_topic_count?: number; previous?: Array<any>; club_invitation?: ClubInvitation };
// Match each identifier as a unit, before treating six digits inside it as a booking code.
const identifiers = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b|\+?\d[\d ()-]{8,}\d|\b\d{6}\b/gi;
export function searchHash(value: string) {
  return createHmac('sha256', process.env.SESSION_SECRET!).update(normalizeContact(value)).digest('hex');
}
function kind(value: string): SearchRef['kind'] {
  if (value.includes('@')) return 'email';
  if (/^[\da-f]{8}-/i.test(value)) return 'payment';
  if (/^\d{6}$/.test(value)) return 'code';
  return 'phone';
}
export function registerSearches(context: CaseContext, text: string): { context: CaseContext; exceeded: boolean } {
  const searches = [...(context.searches ?? [])];
  let exceeded = false;
  for (const match of text.matchAll(identifiers)) {
    const hash = searchHash(match[0]);
    if (searches.some(s => s.hash === hash)) continue;
    if (searches.length >= 3) { exceeded = true; continue; }
    searches.push({ ref: `contact_${searches.length + 1}`, hash, kind: kind(match[0]) });
  }
  return { context: { ...context, searches }, exceeded };
}
export function redactHistory(text: string, context: CaseContext): string {
  const replaced = text.replace(identifiers, value => {
    const ref = context.searches?.find(s => s.hash === searchHash(value));
    return ref ? `[${ref.ref}]` : '[контакт скрыт]';
  });
  return safeModelText(replaced);
}
export function resolveSearch(context: CaseContext, ref: unknown): SearchRef | undefined {
  if (typeof ref === 'string') return context.searches?.find(s => s.ref === ref.replace(/^\[|\]$/g, ''));
  return context.searches?.length === 1 ? context.searches[0] : undefined;
}