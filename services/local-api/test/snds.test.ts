import { describe, it, expect } from 'vitest';
import {
  parseSndsData,
  parseSndsIpStatus,
  parseComplaintRate,
  fetchSnds,
  isValidSndsKey,
  extractSndsKey,
  computeMicrosoftHealth,
  type SndsDay,
} from '../src/snds.js';

const NOW = new Date('2026-12-10T12:00:00Z');
const KEY = '1a2b3c4d-1111-2222-3333-444455556666';

const DATA_CSV = [
  '2.28.76.169,12/8/2026 6:00 PM,12/9/2026 6:00 PM,120,118,118,GREEN,< 0.1%,12/8/2026 6:00 PM,12/9/2026 6:00 PM,0,mail.journeys.on-grow.com,,',
  '194.195.243.92,12/8/2026 6:00 PM,12/9/2026 6:00 PM,40,40,40,RED,1.2%,12/8/2026 6:00 PM,12/9/2026 6:00 PM,3,main-srv-2.countcrm.com,,',
].join('\r\n');

const day = (over: Partial<SndsDay> = {}): SndsDay => ({
  ip: '2.28.76.169',
  activity_start: '2026-12-08T18:00:00.000Z',
  activity_end: '2026-12-09T18:00:00.000Z',
  rcpt_commands: 120,
  data_commands: 118,
  recipients: 118,
  filter_result: 'GREEN',
  complaint_rate: '< 0.1%',
  trap_hits: 0,
  sample_helo: 'mail.journeys.on-grow.com',
  ...over,
});

describe('parseSndsData', () => {
  it('reads each IP row of the daily CSV', () => {
    const rows = parseSndsData(DATA_CSV);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(day());
    expect(rows[1]).toMatchObject({ ip: '194.195.243.92', filter_result: 'RED', complaint_rate: '1.2%', trap_hits: 3 });
  });

  it('skips blank, header and malformed lines without throwing', () => {
    const rows = parseSndsData(`IP Address,Activity start\n\nnot,a,row\n${DATA_CSV}\n`);
    expect(rows.map((r) => r.ip)).toEqual(['2.28.76.169', '194.195.243.92']);
  });

  it('follows a header row when Microsoft sends one, in any column order', () => {
    const rows = parseSndsData(
      'Filter Result,IP Address,Activity Start,Activity End,Message Recipients,Complaint Rate\nRED,2.28.76.169,12/8/2026 6:00 PM,12/9/2026 6:00 PM,50,0.5%',
    );
    expect(rows[0]).toMatchObject({ ip: '2.28.76.169', filter_result: 'RED', recipients: 50, complaint_rate: '0.5%', trap_hits: null });
  });

  it('accepts ISO timestamps too', () => {
    const rows = parseSndsData('2.28.76.169,2026-12-08T18:00:00Z,2026-12-09T18:00:00Z,1,1,1,YELLOW,0.2%,,,0,h,,');
    expect(rows[0]).toMatchObject({ activity_start: '2026-12-08T18:00:00.000Z', filter_result: 'YELLOW' });
  });
});

describe('parseSndsIpStatus', () => {
  it('reads blocked ranges', () => {
    expect(parseSndsIpStatus('194.195.243.92,194.195.243.92,Yes,Blocked due to user complaints\r\n')).toEqual([
      { first_ip: '194.195.243.92', last_ip: '194.195.243.92', blocked: true, reason: 'Blocked due to user complaints' },
    ]);
  });
  it('an empty answer means nothing is blocked', () => {
    expect(parseSndsIpStatus('')).toEqual([]);
  });
});

describe('parseComplaintRate', () => {
  it('reads percentages, treating "< x%" as below x', () => {
    expect(parseComplaintRate('1.2%')).toBe(1.2);
    expect(parseComplaintRate('< 0.1%')).toBe(0);
    expect(parseComplaintRate('')).toBeNull();
  });
});

describe('isValidSndsKey', () => {
  it('accepts a GUID-like key and refuses anything that could alter the URL', () => {
    expect(isValidSndsKey(KEY)).toBe(true);
    expect(isValidSndsKey('abc&x=1')).toBe(false);
    expect(isValidSndsKey('')).toBe(false);
  });
});

describe('extractSndsKey', () => {
  it('takes the key out of either link SNDS shows, or a bare key', () => {
    expect(extractSndsKey(`https://substrate.office.com/ip-domain-management-snds/SNDS/DataKey?Key=${KEY}`)).toBe(KEY);
    expect(extractSndsKey(` https://substrate.office.com/ip-domain-management-snds/SNDS/IpStatusKey?Key=${KEY} `)).toBe(KEY);
    expect(extractSndsKey(KEY)).toBe(KEY);
  });
  it('refuses a link without a key, or a key that could change the URL', () => {
    expect(extractSndsKey('https://substrate.office.com/ip-domain-management-snds/SNDS/DataKey')).toBeNull();
    expect(extractSndsKey('abc/../x?y=1')).toBeNull();
    expect(extractSndsKey(42)).toBeNull();
  });
});

describe('fetchSnds', () => {
  it('calls both SNDS feeds with the key and parses them', async () => {
    const urls: string[] = [];
    const r = await fetchSnds(KEY, async (url) => {
      urls.push(url);
      return { status: 200, text: /IpStatusKey/.test(url) ? '' : DATA_CSV };
    });
    expect(urls).toContain(`https://substrate.office.com/ip-domain-management-snds/SNDS/DataKey?Key=${KEY}`);
    expect(urls).toContain(`https://substrate.office.com/ip-domain-management-snds/SNDS/IpStatusKey?Key=${KEY}`);
    expect(r.ok && r.days).toHaveLength(2);
  });

  it('reports a page instead of CSV as a refused key', async () => {
    const r = await fetchSnds(KEY, async () => ({ status: 200, text: '<!DOCTYPE html><html>Sign in</html>' }));
    expect(r).toMatchObject({ ok: false });
    expect(!r.ok && r.error).toMatch(/key/i);
  });

  it('explains a 404 as an expired link', async () => {
    const r = await fetchSnds(KEY, async () => ({ status: 404, text: '' }));
    expect(!r.ok && r.error).toMatch(/expire/);
  });

  it('reports an HTTP error and never throws on a network failure', async () => {
    expect(await fetchSnds(KEY, async () => ({ status: 500, text: '' }))).toMatchObject({ ok: false });
    expect(
      await fetchSnds(KEY, async () => {
        throw new Error('ECONNRESET');
      }),
    ).toMatchObject({ ok: false });
  });
});

describe('computeMicrosoftHealth', () => {
  const base = {
    snds: { connected: true, last_fetched_at: '2026-12-10T06:00:00Z', last_error: null, ip_status: [], days: [day()] },
    complaints: [],
    now: NOW,
  };

  it('no issues when everything is green', () => {
    const h = computeMicrosoftHealth(base);
    expect(h.issues).toEqual([]);
    expect(h.snds.ips[0]).toMatchObject({ ip: '2.28.76.169', name: 'Hetzner', filter_result: 'GREEN' });
  });

  it('red filter result is critical, yellow and trap hits are warnings', () => {
    const red = computeMicrosoftHealth({ ...base, snds: { ...base.snds, days: [day({ filter_result: 'RED' })] } });
    expect(red.issues[0]).toMatchObject({ severity: 'critical' });
    const yellow = computeMicrosoftHealth({ ...base, snds: { ...base.snds, days: [day({ filter_result: 'YELLOW', trap_hits: 2 })] } });
    expect(yellow.issues.map((i) => i.severity)).toEqual(['warning', 'warning']);
  });

  it('only the newest day per IP counts', () => {
    const h = computeMicrosoftHealth({
      ...base,
      snds: {
        ...base.snds,
        days: [day({ filter_result: 'RED', activity_start: '2026-12-01T18:00:00.000Z' }), day()],
      },
    });
    expect(h.issues).toEqual([]);
  });

  it('a high complaint rate is a warning', () => {
    const h = computeMicrosoftHealth({ ...base, snds: { ...base.snds, days: [day({ complaint_rate: '0.5%' })] } });
    expect(h.issues[0]?.title).toMatch(/complaint/i);
  });

  it('a block on the SNDS IP status is critical', () => {
    const h = computeMicrosoftHealth({
      ...base,
      snds: { ...base.snds, ip_status: [{ first_ip: '2.28.76.169', last_ip: '2.28.76.169', blocked: true, reason: 'spam' }] },
    });
    expect(h.issues[0]).toMatchObject({ severity: 'critical' });
    expect(h.snds.ips[0]!.blocked).toBe(true);
  });

  it('a failed fetch is a warning; not connected is no issue', () => {
    expect(computeMicrosoftHealth({ ...base, snds: { ...base.snds, last_error: 'refused' } }).issues[0]).toMatchObject({
      severity: 'warning',
    });
    expect(
      computeMicrosoftHealth({ ...base, snds: { connected: false, last_fetched_at: null, last_error: null, ip_status: [], days: [] } }).issues,
    ).toEqual([]);
  });

  it('warns when the link is about to expire, and once it has', () => {
    const soon = computeMicrosoftHealth({ ...base, snds: { ...base.snds, key_saved_at: '2026-11-13T12:00:00Z' } });
    expect(soon.issues[0]?.title).toMatch(/expires in 3 days/);
    expect(soon.snds.expires_at).toBe('2026-12-13T12:00:00.000Z');
    const gone = computeMicrosoftHealth({
      ...base,
      snds: { ...base.snds, key_saved_at: '2026-11-01T12:00:00Z', last_error: 'Microsoft no longer accepts this link' },
    });
    expect(gone.issues.map((i) => i.title)).toEqual(['The Microsoft SNDS link has expired']);
    expect(computeMicrosoftHealth({ ...base, snds: { ...base.snds, key_saved_at: '2026-12-01T12:00:00Z' } }).issues).toEqual([]);
  });

  it('JMRP complaints over 0.3% of Microsoft sends warn', () => {
    const h = computeMicrosoftHealth({
      ...base,
      complaints: [{ provider: 'microsoft', count: 2, sent: 100, last_at: '2026-12-09T10:00:00Z' }],
    });
    expect(h.complaints[0]).toMatchObject({ provider: 'microsoft', rate: 2 });
    expect(h.issues[0]?.title).toMatch(/spam/i);
  });
});
