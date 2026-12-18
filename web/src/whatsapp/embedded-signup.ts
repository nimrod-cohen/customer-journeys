// "Connect with Facebook" — Meta's Embedded Signup, browser side. The customer picks
// their business and phone number in Facebook's own window. Two things come back:
// a one-time CODE (the login callback) and the chosen ids (a message posted from the
// Facebook window). Both go to our server, which trades the code for the real token;
// nothing secret is ever handled here.

export interface EmbeddedSignupConfig {
  app_id: string;
  config_id: string;
  api_version: string;
}

export type SignupMessage =
  | { kind: 'finished'; phoneNumberId: string; wabaId: string }
  | { kind: 'incomplete' }
  | { kind: 'cancelled' }
  | { kind: 'error'; message: string };

const isFacebookOrigin = (origin: string): boolean => {
  try {
    const u = new URL(origin);
    return u.protocol === 'https:' && (u.hostname === 'facebook.com' || u.hostname.endsWith('.facebook.com'));
  } catch {
    return false;
  }
};

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * Read one window message. Null for anything that is not an Embedded Signup message
 * from Facebook itself — any page can post to this window, and Facebook's script
 * posts unrelated messages of its own. Pure.
 */
export function parseSignupMessage(origin: string, data: unknown): SignupMessage | null {
  if (!isFacebookOrigin(origin) || typeof data !== 'string') return null;
  let m: { type?: unknown; event?: unknown; data?: Record<string, unknown> };
  try {
    m = JSON.parse(data) as typeof m;
  } catch {
    return null;
  }
  if (!m || m.type !== 'WA_EMBEDDED_SIGNUP') return null;
  const d = m.data ?? {};
  const event = text(m.event);
  if (event === 'CANCEL') return { kind: 'cancelled' };
  if (event === 'ERROR') return { kind: 'error', message: text(d.error_message) || 'Facebook reported an error.' };
  if (event.startsWith('FINISH')) {
    const phoneNumberId = text(d.phone_number_id);
    const wabaId = text(d.waba_id);
    return phoneNumberId && wabaId ? { kind: 'finished', phoneNumberId, wabaId } : { kind: 'incomplete' };
  }
  return null;
}

interface FacebookSdk {
  init(opts: Record<string, unknown>): void;
  login(cb: (res: { authResponse?: { code?: string } | null }) => void, opts: Record<string, unknown>): void;
}
declare global {
  interface Window {
    FB?: FacebookSdk;
  }
}

let sdk: Promise<FacebookSdk> | null = null;

/** Fetch Facebook's script once and initialise it for our app. */
export function loadFacebookSdk(cfg: EmbeddedSignupConfig): Promise<FacebookSdk> {
  sdk ??= new Promise<FacebookSdk>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://connect.facebook.net/en_US/sdk.js';
    s.async = true;
    s.crossOrigin = 'anonymous';
    s.onload = () => {
      if (!window.FB) return reject(new Error('Facebook did not load.'));
      window.FB.init({ appId: cfg.app_id, autoLogAppEvents: false, xfbml: false, version: cfg.api_version });
      resolve(window.FB);
    };
    s.onerror = () => {
      sdk = null; // let a later click try again
      reject(new Error('Could not reach Facebook. Check that nothing is blocking it (an ad blocker, for example).'));
    };
    document.head.appendChild(s);
  });
  return sdk;
}

const NO_NUMBER = 'Facebook finished without a phone number. Please try again and choose a number.';
/** The ids normally arrive before the code; this is how long we wait if they have not. */
const MESSAGE_GRACE_MS = 5000;

/**
 * Open Facebook's signup window and wait for both halves of its answer. Resolves
 * null when the person closes the window; rejects with a readable reason otherwise.
 * Call `loadFacebookSdk` beforehand (on mount) so the window opens on the click.
 */
export async function runEmbeddedSignup(
  cfg: EmbeddedSignupConfig,
): Promise<{ code: string; phoneNumberId: string; wabaId: string } | null> {
  const FB = await loadFacebookSdk(cfg);
  return new Promise((resolve, reject) => {
    let code: string | null = null;
    let picked: { phoneNumberId: string; wabaId: string } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (run: () => void): void => {
      window.removeEventListener('message', onMessage);
      if (timer) clearTimeout(timer);
      run();
    };
    const settle = (): void => {
      if (code && picked) {
        const done = { code, ...picked };
        finish(() => resolve(done));
      }
    };
    function onMessage(ev: MessageEvent): void {
      const m = parseSignupMessage(ev.origin, ev.data);
      if (!m) return;
      if (m.kind === 'finished') {
        picked = { phoneNumberId: m.phoneNumberId, wabaId: m.wabaId };
        settle();
      } else if (m.kind === 'error') finish(() => reject(new Error(m.message)));
      else if (m.kind === 'incomplete') finish(() => reject(new Error(NO_NUMBER)));
      // 'cancelled' is settled by the login callback, which always follows.
    }
    window.addEventListener('message', onMessage);

    // Facebook's script rejects an async function here, so this stays a plain one.
    FB.login(
      (res) => {
        const got = res.authResponse?.code;
        if (!got) return finish(() => resolve(null));
        code = got;
        settle();
        if (!picked) timer = setTimeout(() => finish(() => reject(new Error(NO_NUMBER))), MESSAGE_GRACE_MS);
      },
      {
        config_id: cfg.config_id,
        response_type: 'code',
        override_default_response_type: true,
        extras: { setup: {}, featureType: '', sessionInfoVersion: '3' },
      },
    );
  });
}
