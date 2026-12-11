// Which inbound WhatsApp replies are an opt-out / opt-in request. Pure.
import { describe, it, expect } from 'vitest';
import { optOutIntent } from '../src/whatsapp-optout.js';

describe('optOutIntent', () => {
  it.each(['STOP', 'stop', ' Stop. ', 'STOP!', 'unsubscribe', 'STOPALL', 'הסר', 'הסרה', ' הסר! '])('%j is a stop', (t) => {
    expect(optOutIntent(t)).toBe('stop');
  });
  it.each(['START', 'start', 'Unstop', 'התחל'])('%j is a start', (t) => {
    expect(optOutIntent(t)).toBe('start');
  });
  it.each([null, '', 'please stop calling me', "don't stop", 'stopwatch', 'הסר אותי מהקבוצה של יוסי', 'Hi'])(
    '%j is neither — only the bare keyword counts',
    (t) => {
      expect(optOutIntent(t)).toBeNull();
    },
  );
});
