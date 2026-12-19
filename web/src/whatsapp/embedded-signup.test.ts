import { describe, it, expect } from 'vitest';
import { parseSignupMessage } from './embedded-signup.js';

const msg = (o: unknown): string => JSON.stringify(o);
const FB = 'https://www.facebook.com';

describe('parseSignupMessage', () => {
  it('reads the chosen number and account from a finished signup', () => {
    const data = msg({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH', data: { phone_number_id: '1055', waba_id: '9988' } });
    expect(parseSignupMessage(FB, data)).toEqual({ kind: 'finished', phoneNumberId: '1055', wabaId: '9988' });
    expect(parseSignupMessage('https://web.facebook.com', data)).toMatchObject({ kind: 'finished' });
  });

  it('ignores anything not sent by Facebook', () => {
    const data = msg({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH', data: { phone_number_id: '1', waba_id: '2' } });
    expect(parseSignupMessage('https://evil.example', data)).toBeNull();
    expect(parseSignupMessage('https://facebook.com.evil.example', data)).toBeNull();
    expect(parseSignupMessage('https://notfacebook.com', data)).toBeNull();
  });

  it('ignores other messages and garbage', () => {
    expect(parseSignupMessage(FB, 'cb=f123&domain=x')).toBeNull();
    expect(parseSignupMessage(FB, msg({ type: 'OTHER' }))).toBeNull();
    expect(parseSignupMessage(FB, { not: 'a string' })).toBeNull();
  });

  it('a signup that ended without a phone number is incomplete', () => {
    expect(parseSignupMessage(FB, msg({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH_ONLY_WABA', data: { waba_id: '9988' } }))).toEqual({
      kind: 'incomplete',
    });
    expect(parseSignupMessage(FB, msg({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH', data: { waba_id: '9988' } }))).toEqual({ kind: 'incomplete' });
  });

  it('reports a cancel and an error', () => {
    expect(parseSignupMessage(FB, msg({ type: 'WA_EMBEDDED_SIGNUP', event: 'CANCEL', data: { current_step: 'PHONE' } }))).toEqual({ kind: 'cancelled' });
    expect(parseSignupMessage(FB, msg({ type: 'WA_EMBEDDED_SIGNUP', event: 'ERROR', data: { error_message: 'Boom' } }))).toEqual({
      kind: 'error',
      message: 'Boom',
    });
  });
});
