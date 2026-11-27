import { readFile, rm, writeFile } from 'node:fs/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import request from 'supertest';
import * as crm from '../src/http/vy/crm.js';
import * as kort from '../src/http/vy/kort.js';
import { esc } from '../src/http/vy/mall.js';
import { EnvSchema } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { withTransaction } from '../src/db/tx.js';
import { hamtaEllerSkapaProjekt } from '../src/services/arenden.js';
import { sattKundkoppling } from '../src/services/kundkoppling.js';
import { TEST_CRM_KONF } from './env.js';
import { kor, nyNyckel, raknaRader, seedaTeam, TENANT_ID } from './helpers.js';

const STANGD_PORT = 'http://127.0.0.1:1';
const TESTTOKEN = 'TESTTOKEN-KORTFALT-FAR-ALDRIG-SYNAS';
const TESTBOLAG = '00000000-0000-4000-8000-000000000118';
const TESTKUND = '11800000-0000-4000-8000-000000000118';
const ANNAN_KUND = '11800000-0000-4000-8000-000000000119';
const PRIVAT = 'Källa i ett privat område — visas inte på kortet.';
const MAILACTION = 'get_crm_thread';
const UPPDRAGSACTION = 'list_projects';
const MAILFALT = {
  slag: 'kind', kanal: 'tag', kalla: 'source_system', id: 'ref_id', rubrik: 'title', datum: 'at',
  privat: null, ovriga: ['who', 'source_ref', 'amount_ore', 'invoice_id'],
} as const;
const UPPDRAGSFALT = {
  kund: 'customer_id', id: 'id', namn: 'name', status: 'status',
  ovriga: ['hourly_rate_ore', 'budget_ore', 'number', 'customer_name', 'total_minutes', 'billable_minutes'],
} as const;
const LOCKBETEN_MAIL = [
  'body', 'text', 'snippet', 'html', 'from', 'to', 'cc', 'bcc', 'sender', 'avsandare', 'email', 'adress',
  ...MAILFALT.ovriga,
];
const LOCKBETEN_UPPDRAG = ['belopp', 'amount', 'faktura', 'invoice', 'pris', 'timpris', 'arvode', ...UPPDRAGSFALT.ovriga];
const RELATION = {
  organization_id: 'M-ORG', name: 'M-kund', status: 'active', last_contact_at: null, days_silent: null,
};
const TOM_LISTA = { poster: [], okanda: 0 };
const M: Record<string, string> = {};
let app: Express;

function konfiguration(): string {
  return JSON.stringify({ mcpServers: { redovisning: { env: {
    REDOVISNING_API_URL: STANGD_PORT,
    REDOVISNING_COMPANY_ID: TESTBOLAG,
    REDOVISNING_AGENT_TOKEN: TESTTOKEN,
  } } } });
}
function rad(falt: Record<string, unknown>): Record<string, unknown> { return { ...falt }; }
function lockbeten(namn: readonly string[]): Record<string, string> {
  return Object.fromEntries(namn.map((n) => [n, `LOCKBETE-${n}`]));
}
function mailrad(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return rad({
    [MAILFALT.slag]: 'interaction', [MAILFALT.kanal]: 'email', [MAILFALT.kalla]: 'gmail',
    [MAILFALT.id]: 'M-trad', [MAILFALT.rubrik]: '<script>"& Ämne — LOCKBETE-utdrag',
    [MAILFALT.datum]: '2026-10-18T11:52:00.000Z', ...lockbeten(LOCKBETEN_MAIL), ...extra,
  });
}
function uppdragsrad(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return rad({
    [UPPDRAGSFALT.kund]: TESTKUND, [UPPDRAGSFALT.id]: 'M/projekt &',
    [UPPDRAGSFALT.namn]: '<script>"& Uppdrag', [UPPDRAGSFALT.status]: 'active',
    ...lockbeten(LOCKBETEN_UPPDRAG), ...extra,
  });
}
function antal(relation = 0, ataganden = 0, uppdrag = 0, mail = 0): Record<string, number> {
  return { crm_relation_state: relation, list_crm_commitments: ataganden, [UPPDRAGSACTION]: uppdrag, [MAILACTION]: mail };
}
function utanKrom(html: string): string {
  const i = html.indexOf('</header>');
  return i === -1 ? html : html.slice(i);
}
async function sida(identifier: string): Promise<string> {
  const svar = await request(app).get(`/vy/arende/${identifier}`);
  expect(svar.status).toBe(200);
  expect(svar.text).toContain(identifier);
  expect(svar.text).toContain('M ärende');
  return svar.text;
}
function falt(html: string, id: string): string {
  const ankare = `<section id="falt-${id}">`;
  expect(html.split(ankare).length - 1).toBe(1);
  const start = html.indexOf(ankare);
  const slut = html.indexOf('</section>', start);
  expect(slut).toBeGreaterThan(-1);
  return html.slice(start, slut + '</section>'.length);
}
function lagestext(avsnitt: string): string | null {
  return /<p class=notis>([^<]*)<\/p><\/section>$/.exec(avsnitt)?.[1] ?? null;
}
function utanLockbeten(varde: unknown): void { expect(JSON.stringify(varde)).not.toContain('LOCKBETE-'); }

beforeAll(async () => {
  await writeFile(TEST_CRM_KONF, konfiguration(), 'utf8');
  crm.nollstallCrmCache();
  app = createApp();
  await seedaTeam();
  const nyckel = await nyNyckel({ typ: 'agent', namn: 'hermes' });
  await withTransaction(async (client) => {
    for (const namn of ['M-kopplat', 'M-annan', 'M-internt', 'M-oavgjort']) {
      await hamtaEllerSkapaProjekt(client, TENANT_ID, namn);
    }
    await sattKundkoppling(client, TENANT_ID, 'M-kopplat', {
      status: 'kopplad', kund_id: TESTKUND, kund_kalla: 'redovisning',
    });
    await sattKundkoppling(client, TENANT_ID, 'M-annan', {
      status: 'kopplad', kund_id: ANNAN_KUND, kund_kalla: 'annat-system',
    });
    await sattKundkoppling(client, TENANT_ID, 'M-internt', { status: 'intern' });
  }, TENANT_ID);
  for (const [namn, projekt] of Object.entries({
    kopplat: 'M-kopplat', annan: 'M-annan', internt: 'M-internt', oavgjort: 'M-oavgjort', utan: null,
  })) {
    const svar = await kor(app, nyckel, 'create_issue', {
      team_key: 'LOC', title: `M ärende ${namn}`, ...(projekt === null ? {} : { projekt }),
    });
    expect(svar.status).toBe(200);
    M[namn] = svar.body.result.identifier;
  }
});

describe('D-3/Story 11.8 AK 2, 3: läskontrakt och tillåtelselistor', () => {
  it('M1 (AK 2, 3): den frysta tabellen har exakt de fyra beslutade läsningarna', () => {
    const vantat = {
      relation: { action: 'crm_relation_state', indata: {} },
      ataganden: { action: 'list_crm_commitments', indata: { status: 'open' } },
      mail: { action: MAILACTION, indata: { filter: 'kontakt', limit: 60 } },
      uppdrag: { action: UPPDRAGSACTION, indata: {} },
    };
    expect(crm.CRM_UPPSLAG).toEqual(vantat);
    expect(Object.isFrozen(crm.CRM_UPPSLAG)).toBe(true);
    expect(() => expect({ ...vantat, femte: {} }).toEqual(vantat)).toThrow();
  });

  it('M2 (AK 2): bara läsbart ämne, datum och länk förs vidare från mailraderna', () => {
    const rader = [
      mailrad(), mailrad({ kind: 'commitment' }), mailrad({ tag: 'meeting' }),
      mailrad({ title: 'Ämne utan avgränsare' }), mailrad({ title: '— Ämne — utdrag' }),
      mailrad({ title: 'Ämne — utdrag', source_system: 'annat' }),
      mailrad({ ref_id: 'M-privatflagga', privat: true }), mailrad({ ref_id: 'M-feldatum', at: '2026-10-18' }),
    ];
    const bolag = 'M/bolag &';
    const ut = crm.somMailtradar(rader, RELATION, bolag);
    const lank = `${crm.CRM_VY_BAS}/app/c/${encodeURIComponent(bolag)}/relations/${encodeURIComponent('M-ORG')}`;
    expect(ut).toEqual({ poster: [
      { id: 'M-trad', rubrik: '<script>"& Ämne', datum: '2026-10-18', privat: false, lank },
      { id: 'M-privatflagga', rubrik: '<script>"& Ämne', datum: '2026-10-18', privat: false, lank },
      { id: 'M-feldatum', rubrik: '<script>"& Ämne', datum: null, privat: false, lank },
    ], okanda: 3 });
    for (const post of ut!.poster) expect(Object.keys(post).sort()).toEqual(['datum', 'id', 'lank', 'privat', 'rubrik']);
    utanLockbeten(ut);
    for (const fel of [7, 'fel', {}]) expect(crm.somMailtradar(fel, RELATION, bolag)).toBeNull();
    expect(crm.somMailtradar([], RELATION, bolag)).toEqual(TOM_LISTA);
    expect(() => utanLockbeten(rader)).toThrow();
    expect(crm.somMailtradar([mailrad({ ref_id: null }), mailrad({ title: '  — text' })], RELATION, bolag))
      .toEqual({ poster: [], okanda: 2 });
  });

  it('M3 (AK 3): kund-id avgör urvalet och belopp och fakturor stannar utanför', () => {
    const ut = crm.somKunduppdrag([
      uppdragsrad(), uppdragsrad({ customer_id: ANNAN_KUND }), uppdragsrad({ name: null }),
    ], TESTKUND, 'M/bolag &');
    expect(ut).toEqual({ poster: [{
      id: 'M/projekt &', namn: '<script>"& Uppdrag', status: 'active',
      lank: `${crm.CRM_VY_BAS}/app/c/${encodeURIComponent('M/bolag &')}/projects/${encodeURIComponent('M/projekt &')}`,
    }], okanda: 1 });
    expect(Object.keys(ut!.poster[0]!).sort()).toEqual(['id', 'lank', 'namn', 'status']);
    utanLockbeten(ut);
    for (const fel of [7, 'fel', {}]) expect(crm.somKunduppdrag(fel, TESTKUND, TESTBOLAG)).toBeNull();
    expect(crm.somKunduppdrag([], TESTKUND, TESTBOLAG)).toEqual(TOM_LISTA);
    expect(() => utanLockbeten(uppdragsrad())).toThrow();
  });
});

describe('D-3/Story 11.8 AK 1, 2, 4: uppslagets gränser', () => {
  it('M4 (AK 1, 2, 4): fel cachas, andra källor hoppas över och konfigurationsfel kastar aldrig', async () => {
    const koppling = { kund_id: TESTKUND, kund_kalla: 'redovisning' };
    crm.nollstallCrmCache();
    await expect(crm.hamtaCrm(koppling)).resolves.toBeNull();
    expect(crm.crmAnropPerAction()).toEqual(antal(1, 1, 1));
    expect(crm.crmAnrop()).toBe(1);
    await expect(crm.hamtaCrm(koppling)).resolves.toBeNull();
    expect(crm.crmAnrop()).toBe(1);
    const felrakning = crm.crmAnropPerAction();
    expect(felrakning).toEqual(antal(1, 1, 1));
    felrakning[MAILACTION] = 99;
    expect(crm.crmAnropPerAction()[MAILACTION]).toBe(0);
    crm.nollstallCrmCache();
    for (const k of [{ kund_id: TESTKUND, kund_kalla: 'annat-system' }, { kund_id: null, kund_kalla: null }]) {
      await expect(crm.hamtaCrm(k)).resolves.toBeUndefined();
    }
    expect(crm.crmAnropPerAction()).toEqual(antal());
    expect(crm.crmAnropPerAction()).not.toEqual(antal(1, 1, 1));
    try {
      for (const innehall of [null, '{trasigt', JSON.stringify({ mcpServers: { redovisning: { env: {
        REDOVISNING_API_URL: STANGD_PORT, REDOVISNING_COMPANY_ID: TESTBOLAG,
      } } } })]) {
        if (innehall === null) await rm(TEST_CRM_KONF, { force: true });
        else await writeFile(TEST_CRM_KONF, innehall, 'utf8');
        crm.nollstallCrmCache();
        await expect(crm.hamtaCrm(koppling)).resolves.toBeNull();
        expect(crm.crmAnropPerAction()).toEqual(antal());
      }
    } finally {
      await writeFile(TEST_CRM_KONF, konfiguration(), 'utf8');
      crm.nollstallCrmCache();
    }
    const fullt = { bolag: TESTBOLAG, relation: RELATION, ataganden: [], mailtradar: TOM_LISTA, uppdrag: TOM_LISTA };
    const fallen = [null, { ...fullt, mailtradar: null }, { ...fullt, uppdrag: null }, fullt];
    expect(fallen.map(crm.cachetid)).toEqual([30000, 30000, 30000, 300000]);
    expect(fallen.map((l) => l === null ? 30000 : 300000)).not.toEqual([30000, 30000, 30000, 300000]);
  });

  it('M5 (AK 1, 2, 3): bara redovisningens projekt slås upp och felvägen ger en hel sida', async () => {
    expect(() => expect(antal(1, 1, 1)).toEqual(antal())).toThrow();
    crm.nollstallCrmCache();
    const fore = await raknaRader('events');
    for (const namn of ['annan', 'internt', 'oavgjort', 'utan']) {
      await sida(M[namn]!);
      expect(crm.crmAnropPerAction()).toEqual(antal());
    }
    await sida(M.kopplat!);
    expect(crm.crmAnropPerAction()).toEqual(antal(1, 1, 1));
    expect(crm.crmAnrop()).toBe(1);
    expect(await raknaRader('events')).toBe(fore);
  });
});

// Egna textkopior ur berättelsen; läses aldrig ur implementationen.
const TEXT = {
  uppdrag: 'Finns inte i plattformen — uppdragen läses ur redovisningen bara när projektets kund är kopplad med källan redovisning (set_project_customer).',
  mail: 'Finns inte i plattformen — plattformen bär inga mail. Mailtrådarna läses ur redovisningen bara när projektets kund är kopplad med källan redovisning (set_project_customer).',
  mailrad: 'Mailen själva finns inte i plattformen. Mailtrådarna läses ur redovisningen bara när projektets kund är kopplad med källan redovisning.',
  mailkalla: 'Trådarna ur redovisningens CRM visas bara med rubrik, datum och länk till kunden i CRM; mailtexten och avsändarna visas aldrig. Urvalet gäller de 60 senaste kontaktpunkterna.',
  mailNere: 'Kunde inte läsas just nu — redovisningens CRM gav inga mailtrådar som kortet kunde läsa.',
  uppdragNere: 'Kunde inte läsas just nu — redovisningens CRM gav inga uppdrag som kortet kunde läsa.',
  kundInteICrm: 'Saknas — kunden finns ännu inte i redovisningens CRM.',
  ingaTradar: 'Inga — redovisningens CRM har ingen mailtråd för kunden bland de 60 senaste kontaktpunkterna (mailen förs in i CRM av mailintaget).',
  ingaUppdrag: 'Inga — redovisningen har inget uppdrag för kunden (uppdrag läggs upp på ett projekt i redovisningen).',
  ejAnslutet: 'Kunde inte läsas — CRM är inte anslutet i den här installationen.',
};
const OKAND = '1 rader ur redovisningens CRM i en form som kortet inte läser — visas inte på kortet.';
const REFERENS = { data: { grund: [{ typ: 'mail', id: 'm-ref-1' }] } };
function lage(extra: Partial<crm.CrmLage> = {}): crm.CrmLage {
  return { bolag: TESTBOLAG, relation: RELATION, ataganden: [], uppdrag: TOM_LISTA, mailtradar: TOM_LISTA, ...extra };
}
function markup(f: kort.Faltlage): string {
  return f.lage === 'varde' ? f.html : `${f.delvis ?? ''}<p class=notis>${esc(f.text)}</p>`;
}
function tomgren(f: kort.Faltlage, namn: string, text: string): void {
  expect(f.lage).toBe(namn);
  expect(f).toHaveProperty('text', text);
}
function uppdragstomfall(): [kort.Crmsvar, crm.CrmLage | null | undefined, string, string][] {
  return [
    ['okopplat', undefined, 'finns_inte', TEXT.uppdrag],
    ['ej_anslutet', undefined, 'kunde_inte', TEXT.ejAnslutet],
    ['svarade_inte', null, 'kunde_inte', TEXT.uppdragNere],
    ['svarade', undefined, 'kunde_inte', TEXT.uppdragNere],
    ['svarade', lage({ uppdrag: null }), 'kunde_inte', TEXT.uppdragNere],
    ['svarade', lage({ relation: null, uppdrag: null }), 'kunde_inte', TEXT.uppdragNere],
    ['svarade', lage({ relation: null }), 'saknas', TEXT.kundInteICrm],
    ['svarade', lage(), 'inga', TEXT.ingaUppdrag],
  ];
}
function mailtomfall(): [kort.Crmsvar, crm.CrmLage | null | undefined, string, string][] {
  return [
    ['ej_anslutet', undefined, 'kunde_inte', TEXT.ejAnslutet],
    ['svarade_inte', null, 'kunde_inte', TEXT.mailNere],
    ['svarade', undefined, 'kunde_inte', TEXT.mailNere],
    ['svarade', lage({ mailtradar: null }), 'kunde_inte', TEXT.mailNere],
    ['svarade', lage({ relation: null, mailtradar: null }), 'kunde_inte', TEXT.mailNere],
    ['svarade', lage({ relation: null }), 'saknas', TEXT.kundInteICrm],
    ['svarade', lage(), 'inga', TEXT.ingaTradar],
  ];
}
function uppdragsvarden(): crm.CrmLage[] {
  return [
    lage({ uppdrag: crm.somKunduppdrag([uppdragsrad(), uppdragsrad({ id: 'M-2', status: null })], TESTKUND, TESTBOLAG) }),
    lage({ uppdrag: crm.somKunduppdrag([uppdragsrad({ name: null })], TESTKUND, TESTBOLAG) }),
    lage({ uppdrag: crm.somKunduppdrag([uppdragsrad({ name: 'jag.md' })], TESTKUND, TESTBOLAG) }),
    lage({ uppdrag: crm.somKunduppdrag([uppdragsrad({ id: 'journal' })], TESTKUND, TESTBOLAG) }),
  ];
}
function mailvarden(): crm.CrmLage[] {
  const publika = crm.somMailtradar([mailrad(), mailrad({ ref_id: 'M-2', at: null })], RELATION, TESTBOLAG)!;
  const privatRubrik = crm.somMailtradar([mailrad({ title: 'journal/2026-10-01.md — utdrag' })], RELATION, TESTBOLAG)!;
  const privatLank = crm.somMailtradar([mailrad()], { ...RELATION, organization_id: 'journal' }, TESTBOLAG)!;
  return [
    lage({ mailtradar: publika }),
    lage({ mailtradar: crm.somMailtradar([mailrad({ title: 'Utan avgränsare' })], RELATION, TESTBOLAG) }),
    lage({ mailtradar: { poster: [
      { id: 'M-hemlig', rubrik: 'Privat ämne', datum: null, privat: true, lank: `${crm.CRM_VY_BAS}/hemlig` },
      ...privatRubrik.poster, ...privatLank.poster,
    ], okanda: 0 } }),
  ];
}
function baraCrmlankar(html: string): void {
  for (const href of html.matchAll(/href="([^"]*)"/g)) {
    expect(href[1]!.startsWith(esc(crm.CRM_VY_BAS))).toBe(true);
  }
}

describe('D-3/Story 11.8 AK 3: Uppdrag på kortet', () => {
  it('M6 (AK 3): varje läge säger vad som lästes och varje värde är säkert', () => {
    for (const [svar, data, namn, text] of uppdragstomfall()) {
      const f = kort.uppdragLage(svar, data);
      tomgren(f, namn, text);
      expect(f).toHaveProperty('delvis', null);
      utanLockbeten(markup(f));
    }
    expect(kort.uppdragLage()).toEqual(kort.uppdragLage('okopplat'));
    const [publikt, okant, privat, privatId] = uppdragsvarden().map((l) => kort.uppdragLage('svarade', l));
    expect(publikt!.lage).toBe('varde');
    const html = markup(publikt!);
    expect(html.match(/<p>/g)).toHaveLength(2);
    expect(html).toContain(esc('<script>"& Uppdrag'));
    expect(html).not.toContain('<script>');
    expect(html).toContain(' · active');
    expect(html).toContain('status saknas');
    for (const u of uppdragsvarden()[0]!.uppdrag!.poster) {
      expect(html).toContain(`href="${esc(u.lank)}" rel="noreferrer noopener"`);
    }
    expect(okant!.lage).toBe('varde');
    expect(markup(okant!)).toBe(`<p>${esc(OKAND)}</p>`);
    for (const f of [privat!, privatId!]) {
      expect(markup(f)).toContain(esc(PRIVAT));
      expect(markup(f)).not.toContain('href=');
    }
    for (const f of [publikt!, okant!, privat!, privatId!]) utanLockbeten(markup(f));
  });
});

describe('D-3/Story 11.8 AK 2: Mail på kortet', () => {
  it('M10 (AK 2, AI-Review): varje CRM-värde anger urvalet av kontaktpunkter även när få mail visas', () => {
    // Taket gäller alla kontaktpunkter före mailurvalet, inte antalet synliga trådar.
    const fallen = [
      [mailrad()],
      Array.from({ length: 59 }, (_, i) => mailrad({ ref_id: `M-${i}` })),
      Array.from({ length: 60 }, (_, i) => mailrad({ ref_id: `M-${i}` })),
      [...Array.from({ length: 59 }, () => mailrad({ tag: 'meeting' })), mailrad()],
      [mailrad(), mailrad({ title: 'Okänd rubrik' })],
      [mailrad({ title: 'Okänd rubrik' })],
      [mailrad({ title: 'journal/2026-10-01.md — utdrag' })],
    ];
    for (const rader of fallen) {
      const data = lage({ mailtradar: crm.somMailtradar(rader, RELATION, TESTBOLAG) });
      for (const referens of [null, REFERENS]) {
        const f = kort.mailLage(referens, [], 'svarade', data);
        expect(f.lage).toBe('varde');
        const html = markup(f);
        expect(html).toContain('de 60 senaste kontaktpunkterna');
        expect(html.endsWith(`<p class=summering>${esc(TEXT.mailkalla)}</p>`)).toBe(true);
        utanLockbeten(html);
      }
    }
    // En referens utan uppslag ska fortsatt bara beskriva plattformens mailreferenser.
    expect(markup(kort.mailLage(REFERENS, []))).not.toContain('60 senaste kontaktpunkterna');
  });

  it('M7 (AK 2): trådar, referenser och alla tomma grenar håller sina egna lägen', () => {
    const utan = kort.mailLage(null, []);
    tomgren(utan, 'finns_inte', TEXT.mail);
    const med = kort.mailLage(REFERENS, []);
    expect(med).toEqual(kort.mailLage(REFERENS, [], 'okopplat'));
    expect(markup(med)).toContain('m-ref-1');
    expect(markup(med)).toContain(esc(TEXT.mailrad));
    expect(med.lage).toBe('varde');
    for (const [svar, data, namn, text] of mailtomfall()) {
      const f = kort.mailLage(null, [], svar, data);
      tomgren(f, namn, text);
      expect(f).toHaveProperty('delvis', null);
      const referenser = kort.mailLage(REFERENS, [], svar, data);
      tomgren(referenser, namn, text);
      expect(markup(referenser).indexOf('m-ref-1')).toBeLessThan(markup(referenser).indexOf(esc(text)));
      utanLockbeten(markup(f));
      utanLockbeten(markup(referenser));
    }
    const [publikt, okant, privat] = mailvarden().map((l) => kort.mailLage(REFERENS, [], 'svarade', l));
    expect(publikt!.lage).toBe('varde');
    const html = markup(publikt!);
    expect(html).toContain(esc('<script>"& Ämne'));
    expect(html).not.toContain('<script>');
    expect(html).toContain('2026-10-18');
    expect(html).toContain('utan datum');
    expect(html.indexOf('mailtråd i CRM')).toBeLessThan(html.indexOf('m-ref-1'));
    expect(html.endsWith(`<p class=summering>${esc(TEXT.mailkalla)}</p>`)).toBe(true);
    for (const t of mailvarden()[0]!.mailtradar!.poster) {
      expect(html).toContain(`href="${esc(t.lank)}" rel="noreferrer noopener"`);
    }
    expect(markup(okant!)).toContain(esc(OKAND));
    expect(markup(privat!).split(esc(PRIVAT)).length - 1).toBe(3);
    expect(markup(privat!)).not.toContain('href=');
    for (const f of [utan, med, publikt!, okant!, privat!]) {
      utanLockbeten(markup(f));
      baraCrmlankar(markup(f));
    }
    expect(() => baraCrmlankar('<p><a href="https://fel.invalid">fel</a></p>')).toThrow();
  });
});

describe('D-3/Story 11.8 AK 1, 2, 3: fälten genom ärendesidan', () => {
  it('M8 (AK 1, 2, 3): kopplat utan svar får felbesked och övriga projekt får sina luckor', async () => {
    expect(() => expect(lagestext('<section><p class=notis>fel</p></section>')).toBe(TEXT.mailNere)).toThrow();
    const fore = await raknaRader('events');
    const html = await sida(M.kopplat!);
    expect(lagestext(falt(html, 'uppdrag'))).toBe(esc(TEXT.uppdragNere));
    expect(lagestext(falt(html, 'mail'))).toBe(esc(TEXT.mailNere));
    expect(html).toContain('CRM-data ej tillgänglig just nu');
    expect(html).not.toContain('CRM — ');
    for (const namn of ['annan', 'internt', 'oavgjort', 'utan']) {
      const s = await sida(M[namn]!);
      expect(lagestext(falt(s, 'uppdrag'))).toBe(esc(TEXT.uppdrag));
      expect(lagestext(falt(s, 'mail'))).toBe(esc(TEXT.mail));
      expect(utanKrom(s)).not.toContain('CRM');
      expect(s).not.toContain('CRM — ');
    }
    expect(await raknaRader('events')).toBe(fore);
  });
});

function hemlighetsfri(html: string): void {
  for (const markor of [
    TESTTOKEN, 'Bearer', 'REDOVISNING_AGENT_TOKEN', 'REDOVISNING_API_URL',
    'REDOVISNING_COMPANY_ID', STANGD_PORT.replace('http://', ''),
  ]) expect(html).not.toContain(markor);
}
function sakerKalltext(text: string): void {
  for (const loggrad of ['console.', 'process.stdout', 'process.stderr']) expect(text).not.toContain(loggrad);
  expect(text.match(/catch \{/g)).toHaveLength(2);
  expect(text).not.toMatch(/\bcatch\s*\(/);
  expect(text.match(/readFile\(/g)).toHaveLength(1);
}

describe('D-4/Story 11.8 AK 4: hemligheterna stannar i processen', () => {
  it('M9 (AK 4, R): varken sidor, fält, loggvägar eller nya inställningar läcker konfigurationen', async () => {
    // Motkontrollerna visar att mätningarna slår ut när en sida eller källtext läcker.
    expect(() => hemlighetsfri(`<p>${TESTTOKEN}</p>`)).toThrow();
    const text = await readFile(new URL('../src/http/vy/crm.ts', import.meta.url), 'utf8');
    for (const tillagg of ['console.log(1);', 'try {} catch (fel) {}', 'Promise.resolve().catch(() => null)']) {
      expect(() => sakerKalltext(`${text}\n${tillagg}`)).toThrow();
    }
    for (const identifier of Object.values(M)) hemlighetsfri(await sida(identifier));
    for (const vag of ['/vy', '/vy/digest', '/vy/sok?q=M']) {
      const svar = await request(app).get(vag);
      expect(svar.status).toBe(200);
      hemlighetsfri(svar.text);
    }
    const faltlagen = [
      ...uppdragstomfall().map(([svar, data]) => kort.uppdragLage(svar, data)),
      ...uppdragsvarden().map((data) => kort.uppdragLage('svarade', data)),
      kort.mailLage(null, []), kort.mailLage(REFERENS, []),
      ...mailtomfall().flatMap(([svar, data]) => [
        kort.mailLage(null, [], svar, data), kort.mailLage(REFERENS, [], svar, data),
      ]),
      ...mailvarden().flatMap((data) => [
        kort.mailLage(null, [], 'svarade', data), kort.mailLage(REFERENS, [], 'svarade', data),
      ]),
    ];
    for (const f of faltlagen) {
      hemlighetsfri(markup(f));
      expect(markup(f)).not.toContain(STANGD_PORT);
    }
    sakerKalltext(text);
    expect(Object.keys(EnvSchema.shape).sort()).toEqual([
      'NODE_ENV', 'PORT', 'HOST', 'DATABASE_URL', 'DATABASE_ADMIN_URL', 'RATE_LIMIT_PER_MINUTE',
      'VAULT_PATH', 'CRM_KONF_PATH', 'VY_PUBLIK_URL', 'ARENDEN_API_URL', 'ARENDEN_API_KEY',
    ].sort());
  });
});
