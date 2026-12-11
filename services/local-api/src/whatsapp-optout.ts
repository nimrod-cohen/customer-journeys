// Opt-out by reply: a customer who answers a WhatsApp message with STOP (or the
// Hebrew הסר) is opted out of SMS + WhatsApp; START opts them back in. Meta requires
// that people can refuse messages, and our App Review text promises this.
//
// Only a BARE keyword counts. "please stop calling me" or "הסר אותי מהקבוצה של יוסי"
// is a conversation for a person to read, not a command — opting someone out on a
// sentence that merely contains the word would silence customers who never asked.
const STOP_WORDS = new Set(['stop', 'stopall', 'unsubscribe', 'הסר', 'הסרה']);
const START_WORDS = new Set(['start', 'unstop', 'התחל']);

/** 'stop' / 'start' for an opt-out / opt-in reply, else null. */
export function optOutIntent(body: string | null | undefined): 'stop' | 'start' | null {
  if (!body) return null;
  // Case, surrounding spaces and trailing punctuation ("Stop.", "STOP!") don't matter.
  const word = body.trim().toLowerCase().replace(/[\s.!?,;:'"״׳-]+$/u, '').replace(/^[\s.!?,;:'"״׳-]+/u, '');
  if (STOP_WORDS.has(word)) return 'stop';
  if (START_WORDS.has(word)) return 'start';
  return null;
}
