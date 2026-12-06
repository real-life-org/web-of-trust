import type { ContactListItem, ConversationSummary } from '../../port'

/** The list's summary of the conversation `key`: its contact's, found by the contact's id or by one of its
 *  aliases (a conversation opened under an id that was joined into the contact since). */
export function summaryOfKey(contacts: readonly ContactListItem[], key: string): ConversationSummary | undefined {
  return contacts.find((c) => `c:${c.id}` === key || c.aliases.some((a) => `c:${a}` === key))?.conversation
}

/** Where the conversation `key` opens: at its first unread message, as the list's summary names it (the
 *  port's projection, by the read marks the count comes from); null: at the bottom. */
export function openingAnchor(contacts: readonly ContactListItem[], key: string): string | null {
  return summaryOfKey(contacts, key)?.firstUnread ?? null
}
