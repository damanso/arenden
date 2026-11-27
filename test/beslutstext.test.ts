// D-3, D-4 (Story 11.9): besluten och svaren står ordagrant på kortet, på den väg David valde 2026-10-18.
// Beslutskön skickar beslutets text och svaret med svarsversionen (väg b), och kortet länkar varje beslut när
// adresskontraktet har en adress per beslut (väg a). Väg (c), att plattformen läser beslutskön, byggs inte
// (AK 4): K6 och K32 i test/arendekort.test.ts vaktar att ingen sådan åtkomst tillkommer.
// Fallistorna: S1 texterna i löpnummerform, i den äldre hashformen och en upprepning (AK 1 och 3); S2 utan texter
// i båda formerna, som i dag (AK 3, R); S3 en text med en avvikande hash (AK 3); S4 den privata märkningen i fem
// fall (AK 5); S5 gränserna för texterna (AK 3); S6 läsmodellens svarstexter för tio ärenden (AK 1, 3 och 5);
// S7 lika många frågor (AK 1); S8 adressmallen ur kontraktets rutter (AK 2); S9 fältet Beslut på funktionsnivå
// (AK 1, 2, 3 och 5); S10 fältet Beslut på sidorna (AK 1, 2, 3 och 5).
import { beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import type { PoolClient } from 'pg';
import request from 'supertest';
import { pool } from '../src/db/pool.js';
import { withTransaction } from '../src/db/tx.js';
import { createApp } from '../src/http/app.js';
// Namnrymder för det som berättelsen lägger till, så att ett fall som behöver en export eller ett fält som
// ännu saknas blir rött och inte fäller hela filen (som i test/arendekort.test.ts).
import * as dokumentet from '../src/http/vy/dokument.js';
import * as kortmodulen from '../src/http/vy/kort.js';
import { datumtid, esc, proveniens } from '../src/http/vy/mall.js';
import { kontraktet, type Kontrakt, type KontraktRutt } from '../src/http/vy/navigation.js';
import * as arendekortet from '../src/services/arendekort.js';
import { kor, nyNyckel, raknaRader, seedaTeam, TENANT_ID } from './helpers.js';

const NU = Date.now();

/**
 * Fältet Beslutets texter ordagrant (Dev Notes → Texterna). Provet har egna kopior och läser dem inte ur
 * modulen. `beslut` är lägestexten från Story 11.5, som fallen här också läser.
 */
const TEXT = {
  beslut: 'Inga — inget beslut kopplat (koppla_beslut).',
  beslutstext: 'Finns inte i plattformen — texten finns i beslutskön.',
  beslutPrivat: 'Texten visas inte — beslutet är privat.',
  beslutLankSaknas: 'Länk saknas — adresskontraktet har ingen adress per beslut.',
  beslutstextSaknas: 'Beslutets text kom inte med svarsversionen — texten finns i beslutskön.',
  svarstextSaknas: 'Svaret kom inte med svarsversionen — texten finns i beslutskön.',
};
/** Kopia av PRIVAT_TEXT i kortmodulen. */
const PRIVAT = 'Källa i ett privat område — visas inte på kortet.';
/** Kopia av raden för en del i fel form (OKAND_DEL i kortmodulen). */
const OKAND_DEL = 'Uppgift i en form som kortet inte läser — visas inte på kortet.';
/** Nyckeln hermes som aktör, skriven av mallmodulens proveniens. */
const PROVENIENS = proveniens('agent', 'hermes');

/** Svarsversionens hash: gemen hex med 16 tecken, unik per beslut och version (0 för den äldre formen). */
function H(beslut: number, version: number): string {
  return `${String(beslut).padStart(5, '0')}a${String(version).padStart(2, '0')}`.padEnd(16, '0');
}

/**
 * Den slutna listan med fula texter (Dev Notes → Fixturen): markup och citattecken, tre sorters radbrytning,
 * blanktecken först och sist, samma tecken i NFD och NFC, tecken utanför BMP och sådant som en renderare hade
 * gjort till länkar eller fetstil.
 */
const FULA_TEXTER: readonly string[] = [
  `<script>alert(1)</script> "citat" & 'apostrof'`,
  'rad ett\nrad två\r\nrad tre',
  '\tinledande tabb och avslutande blanksteg  ',
  'e\u{301} (NFD) bredvid \u{E9} (NFC)',
  '\u{1F9ED} och \u{1D538} med text',
  '[[valvlänk]] LOC-1 journal/2026-10-01 https://exempel.se **fet**',
];
const BESLUTSTEXT = `S-BESLUT ${FULA_TEXTER.join('\n')}`;
const SVARSTEXT = `S-SVAR ${[...FULA_TEXTER].reverse().join(' ¶ ')}`;

/** Byte för byte: samma sträng och samma byte i UTF-8. */
function sammaBytes(varde: unknown, text: string): boolean {
  return (
    typeof varde === 'string' && varde === text && Buffer.from(varde, 'utf8').equals(Buffer.from(text, 'utf8'))
  );
}

/**
 * Texten trimmad rad för rad. BESLUTSTEXT.trim() är lika med BESLUTSTEXT, eftersom texten börjar med «S-BESLUT »
 * och slutar med «**fet**»; kontrollerna trimmar därför varje rad, som tar bort CR, tabben och blanktecknen.
 */
function trimmad(text: string): string {
  return text
    .split('\n')
    .map((rad) => rad.trim())
    .join('\n');
}

let app: Express;
let hermes: string; // agent: Beslutskön i provet är bara nyckeln som anropar actionen

/** Fixturens ärenden, lästa ur svaren. */
const S: Record<string, string> = {};

/** Ärendena: nyckeln i S och titeln. Titlarna börjar med «S » och bär ingen av textmarkörerna. */
const ARENDEN: [string, string][] = [
  ['skriv', 'S skrivvägen'],
  ['text', 'S med texterna'],
  ['aldre', 'S senaste versionen utan text'],
  ['privat', 'S privat beslut'],
  ['utan', 'S utan texter'],
  ['okopplat', 'S okopplat beslut'],
  ['legacy', 'S den äldre hashformen'],
  ['halv', 'S bara beslutets text'],
  ['utanHandelse', 'S version utan händelserad'],
  ['tom', 'S inga beslut'],
  ['fem', 'S fem beslut'],
];

/** De kopplade besluten per ärende (Dev Notes → Fixturen). S.okopplat och S.tom har inget kopplat beslut. */
const KOPPLINGAR: [string, number][] = [
  ['text', 11901],
  ['aldre', 11907],
  ['privat', 11904],
  ['utan', 11902],
  ['utan', 11903],
  ['legacy', 11906],
  ['halv', 11908],
  ['utanHandelse', 11909],
  ['fem', 11911],
  ['fem', 11912],
  ['fem', 11913],
  ['fem', 11914],
  ['fem', 11915],
];

/** Ett anrop som MÅSTE lyckas (som i test/arendekort.test.ts rad 203–207). */
async function steg(nyckel: string, action: string, input: Record<string, unknown>) {
  const svar = await kor(app, nyckel, action, input);
  expect(svar.status, `${action}: ${JSON.stringify(svar.body)}`).toBe(200);
  return svar.body.result;
}

/** registrera_svarsversion med hela svaret och utan krav. */
function svarsversion(input: Record<string, unknown>) {
  return kor(app, hermes, 'registrera_svarsversion', input);
}

interface Handelserad {
  verb: string;
  payload: Record<string, unknown>;
  issue_id: string | null;
  aktor_typ: string;
  aktor_namn: string;
}

/**
 * Händelseraden med högst id. Provens anslutningar bär Locollabs tenant genom PGOPTIONS i test/env.ts, så
 * radsäkerheten släpper igenom raderna (som i test/atagande.test.ts).
 */
async function senasteHandelse(): Promise<Handelserad> {
  const { rows } = await pool.query<Handelserad>(
    'SELECT verb, payload, issue_id, aktor_typ, aktor_namn FROM events ORDER BY id DESC LIMIT 1',
  );
  const rad = rows[0];
  if (!rad) throw new Error('ingen händelserad');
  return rad;
}

/** Raderna i beslut_svarsversion. */
function antalVersioner(): Promise<number> {
  return raknaRader('beslut_svarsversion');
}

/** Instrumentering (som i test/arendekort.test.ts rad 238–254): varje räknad fråga går vidare till riktig Postgres. */
function raknandeKlient(client: PoolClient): { klient: PoolClient; antal: () => number } {
  let antal = 0;
  const klient = new Proxy(client, {
    get(mal, namn) {
      const varde: unknown = Reflect.get(mal, namn, mal);
      if (namn === 'query' && typeof varde === 'function') {
        return (...args: unknown[]) => {
          antal += 1;
          return (varde as (...a: unknown[]) => unknown).apply(mal, args);
        };
      }
      return typeof varde === 'function' ? (varde as (...a: unknown[]) => unknown).bind(mal) : varde;
    },
  });
  return { klient, antal: () => antal };
}

/** Kortets läsmodell för ett ärende, i en egen transaktion. */
function kortFor(identifier: string) {
  return withTransaction(
    (client) => arendekortet.hamtaArendekort(client, TENANT_ID, identifier, () => []),
    TENANT_ID,
  );
}

/** En rad i svarstexter med sina nio fält, och tiden som 'en tid' när den är en Date. */
function svarstext(rad: Record<string, unknown>): Record<string, unknown> {
  return {
    beslut_id: rad.beslut_id,
    version: rad.version,
    svar_hash: rad.svar_hash,
    registrerad: rad.registrerad instanceof Date ? 'en tid' : rad.registrerad,
    aktor_typ: rad.aktor_typ,
    aktor_namn: rad.aktor_namn,
    beslut_text: rad.beslut_text,
    svar_text: rad.svar_text,
    privat: rad.privat,
  };
}

/** Ärendesidan som text, med status 200. */
async function sida(identifier: string): Promise<string> {
  const svar = await request(app).get(`/vy/arende/${identifier}`);
  expect(svar.status, identifier).toBe(200);
  return svar.text;
}

/** Fältets avsnitt, från ankaret till och med nästa </section> (avskrivet ur test/arendekort.test.ts rad 393–401). */
function falt(html: string, id: string): string {
  const ankare = `<section id="falt-${id}">`;
  expect(html.split(ankare).length - 1, `ankaret falt-${id}`).toBe(1);
  const start = html.indexOf(ankare);
  const slut = html.indexOf('</section>', start);
  expect(slut, `avsnittet falt-${id} stängs inte`).toBeGreaterThan(-1);
  return html.slice(start, slut + '</section>'.length);
}

/** Lägestexten när avsnittet slutar med en notis (ett tomt läge), annars null (avskrivet, rad 403–406). */
function lagestext(avsnitt: string): string | null {
  return /<p class=notis>([^<]*)<\/p><\/section>$/.exec(avsnitt)?.[1] ?? null;
}

/** Den exakta omvändningen av esc() i src/http/vy/mall.ts: &amp; sist. */
function avesc(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

/** Texten under etiketten i div.text, avescapad, eller null när etiketten inte står i avsnittet. */
function textIFaltet(avsnitt: string, etikett: string): string | null {
  const borjan = `<div class=text><b>${etikett}:</b> `;
  const start = avsnitt.indexOf(borjan);
  if (start === -1) return null;
  const slut = avsnitt.indexOf('</div>', start + borjan.length);
  return slut === -1 ? null : avesc(avsnitt.slice(start + borjan.length, slut));
}

/** Händelserader vars payload som text innehåller markören. */
async function raderMed(markor: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM events WHERE strpos(payload::text, $1) > 0',
    [markor],
  );
  return rows[0]!.n;
}

let textfixturensLofte: Promise<void> | null = null;

/**
 * Textfixturen, lat och en gång: det cachade löftet återanvänds. Den registrerar med registrera_svarsversion,
 * som tar texterna först efter Uppgift 1, och anropas därför först av S6, S7 och S10. Den gemensamma delen
 * registrerar ingen svarsversion: en registrering med text hade gett 400 före Uppgift 1 och fällt hela filen.
 */
function textfixturen(): Promise<void> {
  textfixturensLofte ??= byggTextfixturen();
  return textfixturensLofte;
}

async function byggTextfixturen(): Promise<void> {
  const registrera = (input: Record<string, unknown>) => steg(hermes, 'registrera_svarsversion', input);
  // S.text: version 1 utan text och version 2 med texterna, båda utan identifier, så att händelseraderna har
  // issue_id null och nås genom kopplingen.
  await registrera({ beslut_id: 11901, svar_hash: H(11901, 1), version: 1 });
  await registrera({
    beslut_id: 11901,
    svar_hash: H(11901, 2),
    version: 2,
    beslut_text: BESLUTSTEXT,
    svar_text: SVARSTEXT,
  });
  // S.aldre: texterna på version 1, och version 2 utan text.
  await registrera({
    beslut_id: 11907,
    svar_hash: H(11907, 1),
    version: 1,
    beslut_text: 'S-ALDRE-BESLUT',
    svar_text: 'S-ALDRE-SVAR',
  });
  await registrera({ beslut_id: 11907, svar_hash: H(11907, 2), version: 2 });
  // S.privat: märkningen utan text.
  await registrera({ beslut_id: 11904, svar_hash: H(11904, 1), version: 1, privat: true });
  // S.utan: 11902 utan text; 11903 har ingen version.
  await registrera({ beslut_id: 11902, svar_hash: H(11902, 1), version: 1 });
  // S.okopplat: registrerad på ärendet, utan koppling.
  await registrera({
    beslut_id: 11905,
    svar_hash: H(11905, 1),
    version: 1,
    identifier: S.okopplat,
    beslut_text: 'S-OKOPPLAT-BESLUT',
    svar_text: 'S-OKOPPLAT-SVAR',
  });
  // S.legacy: den äldre formen utan version.
  await registrera({
    beslut_id: 11906,
    svar_hash: H(11906, 0),
    beslut_text: 'S-LEGACY-BESLUT',
    svar_text: 'S-LEGACY-SVAR',
  });
  // S.halv: bara beslutets text.
  await registrera({ beslut_id: 11908, svar_hash: H(11908, 1), version: 1, beslut_text: 'S-HALV-BESLUT' });
  // S.fem: fem beslut med texter.
  for (let id = 11911; id <= 11915; id++) {
    await registrera({
      beslut_id: id,
      svar_hash: H(id, 1),
      version: 1,
      beslut_text: `S-FEM-${id}`,
      svar_text: `S-FEM-SVAR-${id}`,
    });
  }
  // S.utanHandelse: en bekräftad svarsversion utan händelserad, direkt i tabellen (samma form som rollprovet
  // i test/atagande.test.ts). Radsäkerheten kräver tenanten i transaktionen (migration 0020).
  await withTransaction(async (client) => {
    await client.query(
      'INSERT INTO beslut_svarsversion (tenant_id, beslut_id, version, svar_hash) VALUES ($1, $2, $3, $4)',
      [TENANT_ID, 11909, 1, H(11909, 1)],
    );
  }, TENANT_ID);
}

beforeAll(async () => {
  app = createApp();
  await seedaTeam();
  hermes = await nyNyckel({ typ: 'agent', namn: 'hermes' });
  for (const [nyckel, titel] of ARENDEN) {
    S[nyckel] = (await steg(hermes, 'create_issue', { title: titel, team_key: 'LOC' })).identifier as string;
  }
  for (const [nyckel, beslut] of KOPPLINGAR) {
    await steg(hermes, 'koppla_beslut', { beslut_id: beslut, identifier: S[nyckel] });
  }
});

// ---- Uppgift 1: skrivvägen (b) ---------------------------------------------------------------------------

describe('D-3/Story 11.9 AK 3: Beslutskön skickar texterna med svarsversionen', () => {
  it('S1 (AK 1 och 3): texterna sparas ordagrant i händelseraden, i båda formerna, och en upprepning sparar dem inte igen', async () => {
    // (a) Löpnummerformen med båda texterna.
    const handelser = await raknaRader('events');
    const versioner = await antalVersioner();
    const svar = await svarsversion({
      beslut_id: 11921,
      svar_hash: H(11921, 1),
      version: 1,
      identifier: S.skriv,
      beslut_text: BESLUTSTEXT,
      svar_text: SVARSTEXT,
    });
    expect(svar.status, JSON.stringify(svar.body)).toBe(200);
    expect(svar.body.result).toEqual({ beslut_id: 11921, nyskapad: true });
    expect(await raknaRader('events')).toBe(handelser + 1);
    expect(await antalVersioner()).toBe(versioner + 1);
    const rad = await senasteHandelse();
    expect([rad.aktor_typ, rad.aktor_namn]).toEqual(['agent', 'hermes']);
    expect(rad.verb).toBe('behandlade_svarsversion');
    expect(rad.payload).toEqual({
      beslut_id: 11921,
      svar_hash: H(11921, 1),
      version: 1,
      beslut_text: BESLUTSTEXT,
      svar_text: SVARSTEXT,
    });
    expect(sammaBytes(rad.payload.beslut_text, BESLUTSTEXT)).toBe(true);
    expect(sammaBytes(rad.payload.svar_text, SVARSTEXT)).toBe(true);
    // Kontroll: byte för byte-jämförelsen fäller en trimmad och en NFC-normaliserad text, som båda skiljer sig
    // från originalet.
    expect([trimmad(BESLUTSTEXT) !== BESLUTSTEXT, BESLUTSTEXT.normalize('NFC') !== BESLUTSTEXT]).toEqual([true, true]);
    expect(sammaBytes(rad.payload.beslut_text, trimmad(BESLUTSTEXT))).toBe(false);
    expect(sammaBytes(rad.payload.beslut_text, BESLUTSTEXT.normalize('NFC'))).toBe(false);
    expect(sammaBytes(rad.payload.svar_text, trimmad(SVARSTEXT))).toBe(false);

    // (b) Den äldre formen utan version.
    const aldre = await svarsversion({
      beslut_id: 11922,
      svar_hash: H(11922, 0),
      identifier: S.skriv,
      beslut_text: BESLUTSTEXT,
      svar_text: SVARSTEXT,
    });
    expect(aldre.status, JSON.stringify(aldre.body)).toBe(200);
    expect(aldre.body.result).toEqual({ beslut_id: 11922, nyskapad: true });
    const aldreRad = await senasteHandelse();
    expect(aldreRad.verb).toBe('behandlade_svarsversion');
    expect(aldreRad.payload).toEqual({
      beslut_id: 11922,
      svar_hash: H(11922, 0),
      beslut_text: BESLUTSTEXT,
      svar_text: SVARSTEXT,
    });
    expect(sammaBytes(aldreRad.payload.beslut_text, BESLUTSTEXT)).toBe(true);
    expect(sammaBytes(aldreRad.payload.svar_text, SVARSTEXT)).toBe(true);

    // (c) Samma anrop som (a) igen: upprepningens rad har samma form som i dag, och ingen ny version.
    const fore = await raknaRader('events');
    const foreVersioner = await antalVersioner();
    const igen = await svarsversion({
      beslut_id: 11921,
      svar_hash: H(11921, 1),
      version: 1,
      identifier: S.skriv,
      beslut_text: BESLUTSTEXT,
      svar_text: SVARSTEXT,
    });
    expect(igen.status, JSON.stringify(igen.body)).toBe(200);
    expect(igen.body.result).toEqual({ beslut_id: 11921, nyskapad: false });
    expect(await raknaRader('events')).toBe(fore + 1);
    expect(await antalVersioner()).toBe(foreVersioner);
    const igenRad = await senasteHandelse();
    expect(igenRad.verb).toBe('svarsversionen_var_behandlad');
    expect(igenRad.payload).toEqual({ beslut_id: 11921, svar_hash: H(11921, 1), version: 1 });
  });

  it('S2 (AK 3) (R): utan texterna är svaret och händelseraden exakt som i dag, i båda formerna', async () => {
    const lopnummer = await svarsversion({ beslut_id: 11923, svar_hash: H(11923, 1), version: 1 });
    expect(lopnummer.body).toEqual({
      status: 'ok',
      action: 'registrera_svarsversion',
      result: { beslut_id: 11923, nyskapad: true },
    });
    const forsta = await senasteHandelse();
    expect(forsta.verb).toBe('behandlade_svarsversion');
    expect(forsta.payload).toEqual({ beslut_id: 11923, svar_hash: H(11923, 1), version: 1 });

    const aldre = await svarsversion({ beslut_id: 11924, svar_hash: H(11924, 0) });
    expect(aldre.body).toEqual({
      status: 'ok',
      action: 'registrera_svarsversion',
      result: { beslut_id: 11924, nyskapad: true },
    });
    const andra = await senasteHandelse();
    expect(andra.verb).toBe('behandlade_svarsversion');
    expect(andra.payload).toEqual({ beslut_id: 11924, svar_hash: H(11924, 0) });

    for (const payload of [forsta.payload, andra.payload]) {
      expect(['beslut_text', 'svar_text', 'privat'].filter((nyckel) => Object.hasOwn(payload, nyckel))).toEqual([]);
    }
    // Kontroll: jämförelsen fäller en påhittad payload med en extra nyckel beslut_text.
    expect({ ...forsta.payload, beslut_text: 'S2-PAHITTAD' }).not.toEqual({
      beslut_id: 11923,
      svar_hash: H(11923, 1),
      version: 1,
    });
  });

  it('S3 (AK 3): en text med en annan hash för en registrerad version avvisas med 400 och noll rader', async () => {
    const forsta = await svarsversion({
      beslut_id: 11925,
      svar_hash: H(11925, 1),
      version: 1,
      beslut_text: 'S3-FORSTA-BESLUT',
      svar_text: 'S3-FORSTA-SVAR',
    });
    expect(forsta.status, JSON.stringify(forsta.body)).toBe(200);

    const handelser = await raknaRader('events');
    const versioner = await antalVersioner();
    const svar = await svarsversion({
      beslut_id: 11925,
      svar_hash: H(11925, 2),
      version: 1,
      beslut_text: 'S3-MARKOR-BESLUT',
      svar_text: 'S3-MARKOR-SVAR',
    });
    expect(svar.status).toBe(400);
    expect(svar.body).toEqual({ error: 'svarsversion_hash_avviker' });
    expect(await raknaRader('events')).toBe(handelser);
    expect(await antalVersioner()).toBe(versioner);
    expect(await raderMed('S3-MARKOR')).toBe(0);
    // Kontroll: samma räkning hittar den första registreringens text, så sökningen kan träffa.
    expect(await raderMed('S3-FORSTA')).toBe(1);
  });

  it('S5 (AK 3): texterna tar 1–20 000 tecken utan förbjudna kontrolltecken, och annars avvisas hela anropet', async () => {
    const fall: [string, string][] = [
      ['en tom text', ''],
      ['20 001 tecken', 'x'.repeat(20_001)],
      ['NUL', 'före\u0000efter'],
      ['U+000B', 'före\u000befter'],
    ];
    for (const [falt, beslut] of [
      ['beslut_text', 11929],
      ['svar_text', 11930],
    ] as const) {
      for (const [namn, text] of fall) {
        const handelser = await raknaRader('events');
        const versioner = await antalVersioner();
        const svar = await svarsversion({ beslut_id: beslut, svar_hash: H(beslut, 1), version: 1, [falt]: text });
        expect(svar.status, `${falt}, ${namn}`).toBe(400);
        expect(svar.body.error, `${falt}, ${namn}`).toBe('validation_error');
        expect(await raknaRader('events'), `${falt}, ${namn}`).toBe(handelser);
        expect(await antalVersioner(), `${falt}, ${namn}`).toBe(versioner);
      }
      // Exakt 20 000 tecken sparas, och räkningen visar då en rad till (kontrollen för räkningarna ovan).
      const grans = (falt === 'beslut_text' ? 'b' : 's').repeat(20_000);
      const handelser = await raknaRader('events');
      const svar = await svarsversion({ beslut_id: beslut, svar_hash: H(beslut, 1), version: 1, [falt]: grans });
      expect(svar.status, `${falt}: ${JSON.stringify(svar.body).slice(0, 200)}`).toBe(200);
      expect(await raknaRader('events')).toBe(handelser + 1);
      const rad = await senasteHandelse();
      expect(rad.verb).toBe('behandlade_svarsversion');
      const sparad = rad.payload[falt];
      expect(typeof sparad === 'string' ? sparad.length : null, falt).toBe(20_000);
      expect(sammaBytes(sparad, grans), falt).toBe(true);
    }
  });
});

describe('D-4/Story 11.9 AK 5: ett privat beslut skickas utan text', () => {
  it('S4 (AK 5): märkningen sparas utan text, privat med en text avvisas, och privat: false sparar ingen märkning', async () => {
    // (a) Privat utan text.
    const privat = await svarsversion({ beslut_id: 11926, svar_hash: H(11926, 1), version: 1, privat: true });
    expect(privat.status, JSON.stringify(privat.body)).toBe(200);
    const privatRad = await senasteHandelse();
    expect(privatRad.verb).toBe('behandlade_svarsversion');
    expect(privatRad.payload).toEqual({ beslut_id: 11926, svar_hash: H(11926, 1), version: 1, privat: true });

    // (b) och (c) Privat med beslutets text eller med svaret: 400 och noll rader i båda tabellerna.
    for (const [namn, text] of [
      ['beslut_text', { beslut_text: 'S4B-PRIVAT-BESLUT' }],
      ['svar_text', { svar_text: 'S4C-PRIVAT-SVAR' }],
    ] as const) {
      const handelser = await raknaRader('events');
      const versioner = await antalVersioner();
      const svar = await svarsversion({ beslut_id: 11927, svar_hash: H(11927, 1), version: 1, privat: true, ...text });
      expect(svar.status, namn).toBe(400);
      expect(svar.body.error, namn).toBe('validation_error');
      expect(await raknaRader('events'), namn).toBe(handelser);
      expect(await antalVersioner(), namn).toBe(versioner);
    }

    // (d) privat: false med båda texterna: texterna sparas, märkningen inte.
    const oprivat = await svarsversion({
      beslut_id: 11928,
      svar_hash: H(11928, 1),
      version: 1,
      privat: false,
      beslut_text: 'S4D-BESLUT',
      svar_text: 'S4D-SVAR',
    });
    expect(oprivat.status, JSON.stringify(oprivat.body)).toBe(200);
    const oprivatRad = await senasteHandelse();
    expect(oprivatRad.payload).toEqual({
      beslut_id: 11928,
      svar_hash: H(11928, 1),
      version: 1,
      beslut_text: 'S4D-BESLUT',
      svar_text: 'S4D-SVAR',
    });

    // (e) Samma anrop som (a) igen: upprepningens rad utan märkningen.
    const igen = await svarsversion({ beslut_id: 11926, svar_hash: H(11926, 1), version: 1, privat: true });
    expect(igen.status, JSON.stringify(igen.body)).toBe(200);
    expect(igen.body.result).toEqual({ beslut_id: 11926, nyskapad: false });
    const igenRad = await senasteHandelse();
    expect(igenRad.verb).toBe('svarsversionen_var_behandlad');
    expect(igenRad.payload).toEqual({ beslut_id: 11926, svar_hash: H(11926, 1), version: 1 });

    // Kontroll: markörerna i (b) och (c) står i ingen händelserad, och markören i (d) i exakt en.
    expect([await raderMed('S4B-PRIVAT'), await raderMed('S4C-PRIVAT')]).toEqual([0, 0]);
    expect(await raderMed('S4D-BESLUT')).toBe(1);
  });
});

// ---- Uppgift 2: läsmodellen ------------------------------------------------------------------------------

/** Svarstexterna i läsmodellen som rader med sina nio fält; undefined när fältet saknas. */
function svarstexterI(kort: { svarstexter?: unknown }): Record<string, unknown>[] | undefined {
  return (kort.svarstexter as Record<string, unknown>[] | undefined)?.map(svarstext);
}

/** En rad med en händelserad från nyckeln hermes och de givna fälten. */
function medHandelse(
  beslut_id: number,
  version: number | null,
  svar_hash: string,
  beslut_text: unknown,
  svar_text: unknown,
  privat: unknown,
): Record<string, unknown> {
  return {
    beslut_id,
    version,
    svar_hash,
    registrerad: 'en tid',
    aktor_typ: 'agent',
    aktor_namn: 'hermes',
    beslut_text,
    svar_text,
    privat,
  };
}

describe('D-3/Story 11.9 AK 1: läsmodellen ger den senaste svarsversionens texter per beslut', () => {
  it('S6 (AK 1, 3 och 5): texterna ur den senaste visade versionens händelserad, ordagrant, och aldrig en äldre text', async () => {
    await textfixturen();
    const fore = await raknaRader('events');
    const kort: Record<string, Awaited<ReturnType<typeof kortFor>>> = {};
    for (const nyckel of ['text', 'aldre', 'privat', 'utan', 'okopplat', 'legacy', 'halv', 'utanHandelse', 'tom', 'fem']) {
      kort[nyckel] = await kortFor(S[nyckel]!);
    }
    expect(await raknaRader('events')).toBe(fore);

    // S.text: exakt en rad för 11901, version 2, med texterna byte för byte.
    expect(svarstexterI(kort.text!)).toEqual([medHandelse(11901, 2, H(11901, 2), BESLUTSTEXT, SVARSTEXT, null)]);
    const rad = (kort.text!.svarstexter as Record<string, unknown>[])[0]!;
    expect(Object.keys(rad).sort()).toEqual(
      ['aktor_namn', 'aktor_typ', 'beslut_id', 'beslut_text', 'privat', 'registrerad', 'svar_hash', 'svar_text', 'version'],
    );
    expect(sammaBytes(rad.beslut_text, BESLUTSTEXT)).toBe(true);
    expect(sammaBytes(rad.svar_text, SVARSTEXT)).toBe(true);

    // Den senaste versionen saknar text: ingen äldre text (inte «S-ALDRE-BESLUT»).
    expect(svarstexterI(kort.aldre!)).toEqual([medHandelse(11907, 2, H(11907, 2), null, null, null)]);
    // Märkningen och inga texter.
    expect(svarstexterI(kort.privat!)).toEqual([medHandelse(11904, 1, H(11904, 1), null, null, true)]);
    // 11903 har ingen version och ingen rad.
    expect(svarstexterI(kort.utan!)).toEqual([medHandelse(11902, 1, H(11902, 1), null, null, null)]);
    // Registrerad på ärendet utan koppling: nådd genom issue_id.
    expect(svarstexterI(kort.okopplat!)).toEqual([
      medHandelse(11905, 1, H(11905, 1), 'S-OKOPPLAT-BESLUT', 'S-OKOPPLAT-SVAR', null),
    ]);
    // Den äldre hashformen: version null och fixturens hash.
    expect(svarstexterI(kort.legacy!)).toEqual([
      medHandelse(11906, null, H(11906, 0), 'S-LEGACY-BESLUT', 'S-LEGACY-SVAR', null),
    ]);
    expect(svarstexterI(kort.halv!)).toEqual([medHandelse(11908, 1, H(11908, 1), 'S-HALV-BESLUT', null, null)]);
    // En version utan händelserad: källan och texterna saknas.
    expect(svarstexterI(kort.utanHandelse!)).toEqual([
      {
        beslut_id: 11909,
        version: 1,
        svar_hash: H(11909, 1),
        registrerad: null,
        aktor_typ: null,
        aktor_namn: null,
        beslut_text: null,
        svar_text: null,
        privat: null,
      },
    ]);
    expect(svarstexterI(kort.tom!)).toEqual([]);
    expect(svarstexterI(kort.fem!)).toEqual(
      [11911, 11912, 11913, 11914, 11915].map((id) =>
        medHandelse(id, 1, H(id, 1), `S-FEM-${id}`, `S-FEM-SVAR-${id}`, null),
      ),
    );

    // Kontroll: S.text har två svarsversioner, så valet av den senaste kan slå ut.
    expect(kort.text!.svarsversioner.map((v) => v.version)).toEqual([1, 2]);
  });

  it('S7 (AK 1): lika många frågor utan beslut, med ett och med fem, och svarstexterna kostar ingen fråga per rad', async () => {
    await textfixturen();
    const fragor: Record<string, number> = {};
    let fem: unknown;
    let medSlinga = 0;
    await withTransaction(async (client) => {
      for (const nyckel of ['tom', 'text', 'fem']) {
        const raknare = raknandeKlient(client);
        const kort = await arendekortet.hamtaArendekort(raknare.klient, TENANT_ID, S[nyckel]!, () => []);
        fragor[nyckel] = raknare.antal();
        if (nyckel === 'fem') fem = kort.svarstexter;
      }
      // Kontroll: en påhittad läsning som ställer en fråga till per rad i svarstexter ger fler frågor, så
      // räkningen kan slå ut.
      const raknare = raknandeKlient(client);
      const kort = await arendekortet.hamtaArendekort(raknare.klient, TENANT_ID, S.fem!, () => []);
      const rader = (kort.svarstexter as { beslut_id: number }[] | undefined) ?? [];
      for (const rad of rader) await raknare.klient.query('SELECT $1::int AS beslut_id', [rad.beslut_id]);
      medSlinga = raknare.antal();
    }, TENANT_ID);

    expect(fem).toHaveLength(5);
    expect(fragor.text).toBe(fragor.tom);
    expect(fragor.fem).toBe(fragor.tom);
    expect(medSlinga).toBeGreaterThan(fragor.fem!);
  });
});

// ---- Uppgift 3: väg (a), adressen per beslut -------------------------------------------------------------

/** En klon av kopian med posterna sist i `routes` (som i test/adresskontrakt.test.ts). Kopian ändras aldrig. */
function medRutter(k: Kontrakt, ...poster: KontraktRutt[]): Kontrakt {
  return structuredClone({ ...k, routes: [...k.routes, ...poster] });
}

/** En rutt för Beslutsköns yta (tjänsten hermes) med den publika adressen och de givna avvikelserna. */
function beslutsrutt(publik: string, avvikelse: Partial<KontraktRutt> = {}): KontraktRutt {
  return {
    service: 'hermes',
    method: 'GET',
    router_pattern: publik,
    public_pattern: publik,
    category: 'a',
    owner_id: 'intervention',
    verification: 'source',
    ...avvikelse,
  };
}

describe('D-3/Story 11.9 AK 2: adressen per beslut kommer bara ur adresskontraktet', () => {
  it('S8 (AK 2): beslutsmall ger den första rutten i formen /beslut/:<namn> för hermes och GET, och annars null', () => {
    const kopian = kontraktet();
    const antal = kopian.routes.length;

    // Dagens kopia har bara /beslut (Din insats) och ingen adress per beslut.
    expect(kortmodulen.beslutsmall(kopian.routes)).toBeNull();
    // En klon med rutten för ett enskilt beslut.
    expect(kortmodulen.beslutsmall(medRutter(kopian, beslutsrutt('/beslut/:beslutId')).routes)).toBe(
      '/beslut/:beslutId',
    );
    // Sju rutter som var för sig inte är formen.
    const inteFormen: [string, KontraktRutt][] = [
      ['metoden POST', beslutsrutt('/beslut/:beslutId', { method: 'POST' })],
      ['tjänsten arenden', beslutsrutt('/beslut/:beslutId', { service: 'arenden' })],
      ['/beslut', beslutsrutt('/beslut')],
      ['/beslut/7', beslutsrutt('/beslut/7')],
      ['/beslut/:id/svar', beslutsrutt('/beslut/:id/svar')],
      ['/besluten/:id', beslutsrutt('/besluten/:id')],
      ['/beslut/:id/', beslutsrutt('/beslut/:id/')],
    ];
    for (const [namn, rutt] of inteFormen) {
      expect(kortmodulen.beslutsmall(medRutter(kopian, rutt).routes), namn).toBeNull();
    }
    // Två matchande rutter: den första i kontraktets ordning.
    const tva = medRutter(kopian, beslutsrutt('/beslut/:forsta'), beslutsrutt('/beslut/:andra'));
    expect(kortmodulen.beslutsmall(tva.routes)).toBe('/beslut/:forsta');
    // Parametern byts mot beslutets nummer.
    expect(kortmodulen.beslutsadress('/beslut/:beslutId', 54)).toBe('/beslut/54');

    // Kontroll: posten står sist i en kopia med alla dagens rutter och ger ändå mallen, så funktionen läser
    // hela listan. Kopian på disk ändras inte.
    const sist = medRutter(kopian, beslutsrutt('/beslut/:beslutId'));
    expect([sist.routes.length, sist.routes.at(-1)?.public_pattern]).toEqual([antal + 1, '/beslut/:beslutId']);
    expect(kortmodulen.beslutsmall(sist.routes)).toBe('/beslut/:beslutId');
    expect(kontraktet().routes.length).toBe(antal);
  });
});

// ---- Uppgift 4: fältet Beslut ----------------------------------------------------------------------------

const TID = new Date(NU);
const KOPPLAT_71 = [{ beslut_id: 71, kopplad: TID }];
const VERSION_71 = [{ beslut_id: 71, version: 2, svar_hash: H(71, 2), tillampad: TID }];
const OKOPPLAT_72 = { beslut_id: 72, version: 1, svar_hash: H(72, 1), tillampad: TID };

/** En rad i svarstexter för beslut 71, version 2, med källan och båda texterna, och de givna avvikelserna. */
function textrad71(avvikelse: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    beslut_id: 71,
    version: 2,
    svar_hash: H(71, 2),
    registrerad: TID,
    aktor_typ: 'agent',
    aktor_namn: 'hermes',
    beslut_text: BESLUTSTEXT,
    svar_text: SVARSTEXT,
    privat: null,
    ...avvikelse,
  };
}

const RUBRIK_71 = `<p>beslut #71 · kopplat ${datumtid(TID)}</p>`;
const VERSIONSRAD_71 = `<p>svarsversion 2 · tillämpad ${datumtid(TID)}</p>`;
const BESLUTET = `<div class=text><b>Beslutet:</b> ${esc(BESLUTSTEXT)}</div>`;
const SVARET = `<div class=text><b>Svaret:</b> ${esc(SVARSTEXT)}</div>`;
const KALLA_71 = `<p>Källa: beslutskön, beslut #71, svarsversion 2, registrerad ${datumtid(TID)} av ${PROVENIENS}</p>`;
const UTAN_TEXT = `<p>${TEXT.beslutstext}</p>`;
const LANK = `<p class=summering>${TEXT.beslutLankSaknas}</p>`;

/** Markörerna ur texterna: ingen av dem får stå när texten inte visas. */
function markorer(html: string): string[] {
  return ['S-BESLUT', 'S-SVAR', '<script>'].filter((m) => html.includes(m));
}

describe('D-3/Story 11.9 AK 1, 2, 3 och 5: fältet Beslut visar texterna ordagrant med källan', () => {
  it('S9 (AK 1, 2, 3 och 5): textblocket, källraden, märkningen och länken per beslut på funktionsnivå', () => {
    const beslutLage = kortmodulen.beslutLage as (...a: unknown[]) => { lage: string; html?: string };
    const varde = (html: string) => ({ lage: 'varde', html });

    // Båda texterna: rubriken, versionsraden, texterna ordagrant, källraden och sist raden om länken.
    const bada = beslutLage(KOPPLAT_71, VERSION_71, [textrad71()]);
    expect(bada).toEqual(varde(RUBRIK_71 + VERSIONSRAD_71 + BESLUTET + SVARET + KALLA_71 + LANK));
    const badaHtml = bada.html ?? '';
    expect(sammaBytes(textIFaltet(badaHtml, 'Beslutet'), BESLUTSTEXT)).toBe(true);
    expect(sammaBytes(textIFaltet(badaHtml, 'Svaret'), SVARSTEXT)).toBe(true);
    expect(badaHtml).not.toContain('<script>');

    // Bara beslutets text, och bara svaret.
    expect(beslutLage(KOPPLAT_71, VERSION_71, [textrad71({ svar_text: null })])).toEqual(
      varde(RUBRIK_71 + VERSIONSRAD_71 + BESLUTET + `<p>${TEXT.svarstextSaknas}</p>` + KALLA_71 + LANK),
    );
    expect(beslutLage(KOPPLAT_71, VERSION_71, [textrad71({ beslut_text: null })])).toEqual(
      varde(RUBRIK_71 + VERSIONSRAD_71 + `<p>${TEXT.beslutstextSaknas}</p>` + SVARET + KALLA_71 + LANK),
    );

    // Ingen rad, och en rad utan texter: raden om att texten finns i beslutskön och ingen källrad.
    const utanText = varde(RUBRIK_71 + VERSIONSRAD_71 + UTAN_TEXT + LANK);
    expect(beslutLage(KOPPLAT_71, VERSION_71, [])).toEqual(utanText);
    expect(beslutLage(KOPPLAT_71, VERSION_71, [textrad71({ beslut_text: null, svar_text: null })])).toEqual(utanText);

    // En rad med båda texterna men utan källa (tiden och aktören), helt eller delvis: ingen text visas.
    for (const utan of [
      { registrerad: null, aktor_typ: null, aktor_namn: null },
      { registrerad: null },
      { aktor_typ: null },
      { aktor_namn: null },
    ]) {
      const lage = beslutLage(KOPPLAT_71, VERSION_71, [textrad71(utan)]);
      expect(lage, JSON.stringify(utan)).toEqual(utanText);
      expect([lage.html?.includes('<div class=text>'), lage.html?.includes('Källa:')]).toEqual([false, false]);
      expect(markorer(lage.html ?? ''), JSON.stringify(utan)).toEqual([]);
    }

    // Privat utan text, och privat med båda texterna: bara den fasta meningen.
    const privat = varde(RUBRIK_71 + VERSIONSRAD_71 + `<p>${TEXT.beslutPrivat}</p>` + LANK);
    expect(beslutLage(KOPPLAT_71, VERSION_71, [textrad71({ privat: true, beslut_text: null, svar_text: null })])).toEqual(
      privat,
    );
    const privatMedText = beslutLage(KOPPLAT_71, VERSION_71, [textrad71({ privat: true })]);
    expect(privatMedText).toEqual(privat);
    expect(privatMedText.html).not.toContain('<div class=text>');
    expect(markorer(privatMedText.html ?? '')).toEqual([]);

    // Beslutets text i fel form: raden om formen, och svaret som vanligt.
    expect(beslutLage(KOPPLAT_71, VERSION_71, [textrad71({ beslut_text: 7 })])).toEqual(
      varde(RUBRIK_71 + VERSIONSRAD_71 + `<p>Beslutet: ${OKAND_DEL}</p>` + SVARET + KALLA_71 + LANK),
    );

    // Den äldre hashformen: källraden med hashens första tolv tecken.
    const aldre = beslutLage(
      KOPPLAT_71,
      [{ beslut_id: 71, version: null, svar_hash: H(71, 0), tillampad: TID }],
      [textrad71({ version: null, svar_hash: H(71, 0) })],
    );
    expect(aldre.html).toContain(
      `<p>Källa: beslutskön, beslut #71, svarsversion med hashen <code>${H(71, 0).slice(0, 12)}</code>, ` +
        `registrerad ${datumtid(TID)} av ${PROVENIENS}</p>`,
    );

    // Med mallen: beslutets nummer är en länk, och raden om länken står inte.
    expect(beslutLage(KOPPLAT_71, VERSION_71, [textrad71()], '/beslut/:beslutId')).toEqual(
      varde(
        `<p><a href="/beslut/71">beslut #71</a> · kopplat ${datumtid(TID)}</p>` +
          VERSIONSRAD_71 +
          BESLUTET +
          SVARET +
          KALLA_71,
      ),
    );

    // En mall vars adress är privat: ingen länk och ingen adress, bara den fasta meningen efter rubriken.
    const journal = beslutLage(KOPPLAT_71, VERSION_71, [textrad71()], '/journal/:beslutId');
    expect(journal).toEqual(
      varde(RUBRIK_71 + `<p>${PRIVAT} · länk till beslutet</p>` + VERSIONSRAD_71 + BESLUTET + SVARET + KALLA_71),
    );
    expect([journal.html?.includes('<a'), journal.html?.includes('/journal/71'), journal.html?.includes(LANK)]).toEqual(
      [false, false, false],
    );
    // Kontroll: adressen är privat för privatKalla, och adressen i formen är det inte.
    expect([dokumentet.privatKalla('/journal/71'), dokumentet.privatKalla('/beslut/71')]).toEqual([true, false]);

    // Ett kopplat och ett okopplat beslut: två textblock och raden om länken sist.
    const textrad72 = textrad71({
      beslut_id: 72,
      version: 1,
      svar_hash: H(72, 1),
      beslut_text: 'S9-OKOPPLAT-BESLUT',
      svar_text: 'S9-OKOPPLAT-SVAR',
    });
    expect(beslutLage(KOPPLAT_71, [...VERSION_71, OKOPPLAT_72], [textrad71(), textrad72])).toEqual(
      varde(
        RUBRIK_71 +
          VERSIONSRAD_71 +
          BESLUTET +
          SVARET +
          KALLA_71 +
          '<p>beslut #72 · inte kopplat till ärendet (koppla_beslut)</p>' +
          `<p>svarsversion 1 · tillämpad ${datumtid(TID)}</p>` +
          '<div class=text><b>Beslutet:</b> S9-OKOPPLAT-BESLUT</div>' +
          '<div class=text><b>Svaret:</b> S9-OKOPPLAT-SVAR</div>' +
          `<p>Källa: beslutskön, beslut #72, svarsversion 1, registrerad ${datumtid(TID)} av ${PROVENIENS}</p>` +
          LANK,
      ),
    );

    // Bara ett okopplat beslut med version: läget inga, och det som ändå lästes slutar med raden om länken.
    expect(beslutLage([], [OKOPPLAT_72], [])).toEqual({
      lage: 'inga',
      text: TEXT.beslut,
      delvis:
        '<p>beslut #72 · inte kopplat till ärendet (koppla_beslut)</p>' +
        `<p>svarsversion 1 · tillämpad ${datumtid(TID)}</p>` +
        UTAN_TEXT +
        LANK,
    });
    // Inget beslut: läget inga utan något som ändå lästes.
    expect(beslutLage([], [], [], null)).toEqual({ lage: 'inga', text: TEXT.beslut, delvis: null });
    // Två argument: samma sak som en tom lista och ingen mall.
    expect(beslutLage(KOPPLAT_71, VERSION_71)).toEqual(beslutLage(KOPPLAT_71, VERSION_71, [], null));

    // Kontroll: jämförelsen fäller en påhittad markup där texten är trimmad.
    const trimmadMarkup = `<div class=text><b>Beslutet:</b> ${esc(trimmad(BESLUTSTEXT))}</div>`;
    expect(textIFaltet(trimmadMarkup, 'Beslutet')).not.toBeNull();
    expect(sammaBytes(textIFaltet(trimmadMarkup, 'Beslutet'), BESLUTSTEXT)).toBe(false);
  });

  it('S10 (AK 1, 2, 3 och 5): på sidorna står texterna ordagrant med källan, märkningen och raden per beslut', async () => {
    await textfixturen();
    const titel = Object.fromEntries(ARENDEN);
    const sidor: Record<string, string> = {};
    for (const nyckel of ['text', 'aldre', 'privat', 'utan', 'okopplat', 'legacy']) {
      const html = await sida(S[nyckel]!);
      // Motkontroll först: sidan svarar 200 med ärendets rubrik, så ett rött utfall gäller fältet.
      expect(html, nyckel).toContain(`<h1>${S[nyckel]} — ${titel[nyckel]}</h1>`);
      sidor[nyckel] = html;
    }

    // S.text: texterna byte för byte, källraden ur läsmodellens rad och raden om länken en gång.
    const text = falt(sidor.text!, 'beslut');
    expect(sammaBytes(textIFaltet(text, 'Beslutet'), BESLUTSTEXT)).toBe(true);
    expect(sammaBytes(textIFaltet(text, 'Svaret'), SVARSTEXT)).toBe(true);
    const kort = await kortFor(S.text!);
    const rad = (kort.svarstexter as { beslut_id: number; registrerad: Date }[]).find((r) => r.beslut_id === 11901);
    expect(rad?.registrerad).toBeInstanceOf(Date);
    expect(text).toContain(
      `<p>Källa: beslutskön, beslut #11901, svarsversion 2, registrerad ${datumtid(rad!.registrerad)} av ${PROVENIENS}</p>`,
    );
    expect(text.split(LANK).length - 1).toBe(1);
    expect(text).not.toContain('href="/beslut/');
    expect(sidor.text!.split(esc(BESLUTSTEXT)).length - 1).toBe(1);

    // S.aldre: den senaste versionen saknar text, och den äldre texten står ingenstans på sidan.
    expect(falt(sidor.aldre!, 'beslut')).toContain(UTAN_TEXT);
    expect(['S-ALDRE-BESLUT', 'S-ALDRE-SVAR'].filter((m) => sidor.aldre!.includes(m))).toEqual([]);

    // S.privat: den fasta meningen och ingen text.
    const privat = falt(sidor.privat!, 'beslut');
    expect(privat).toContain(`<p>${TEXT.beslutPrivat}</p>`);
    expect(privat).not.toContain('<div class=text>');

    // S.utan: raden om texten för 11902 (version utan text) och för 11903 (ingen version).
    const utan = falt(sidor.utan!, 'beslut');
    expect(utan.split(UTAN_TEXT).length - 1).toBe(2);

    // S.okopplat: texterna under beslutets rad, läget inga, och texten en gång på sidan (inte i historiken).
    const okopplat = falt(sidor.okopplat!, 'beslut');
    const okopplatRad = '<p>beslut #11905 · inte kopplat till ärendet (koppla_beslut)</p>';
    expect(okopplat).toContain(okopplatRad);
    expect(okopplat.indexOf('<div class=text><b>Beslutet:</b> S-OKOPPLAT-BESLUT</div>')).toBeGreaterThan(
      okopplat.indexOf(okopplatRad),
    );
    expect(okopplat).toContain('<div class=text><b>Svaret:</b> S-OKOPPLAT-SVAR</div>');
    expect(lagestext(okopplat)).toBe(TEXT.beslut);
    expect(sidor.okopplat!.split('S-OKOPPLAT-BESLUT').length - 1).toBe(1);

    // S.legacy: källraden med hashens första tolv tecken.
    expect(falt(sidor.legacy!, 'beslut')).toContain(
      `<p>Källa: beslutskön, beslut #11906, svarsversion med hashen <code>${H(11906, 0).slice(0, 12)}</code>, `,
    );
    expect(textIFaltet(falt(sidor.legacy!, 'beslut'), 'Beslutet')).toBe('S-LEGACY-BESLUT');

    // Kontroll: utan text finns ingen text att jämföra, så jämförelsen kan slå ut.
    expect(textIFaltet(utan, 'Beslutet')).toBeNull();
  });
});
