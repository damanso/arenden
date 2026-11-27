// CRM-kopplingen i vyn (Davids precisering 19/8). Enda modulen i ärendeplattformen
// som rör redovisningen — och den LÄSER bara, med fyra lässignaturer.
//
// SEX invarianter, som granskaren kan läsa av rakt här:
//   1. TOKENET STANNAR I PROCESSEN. Bas-URL, company-id och agent-token läses
//      server-side ur SAMMA konfigfil som crm_ingest.py använder
//      (~/.hermes/redovisning-mcp.json). Tokenet skrivs aldrig i HTML, i en
//      länk, i en logg eller i ett felmeddelande — felen kastas bort helt, bara
//      "gick inte" behålls (se hamtaCrm).
//   2. CRM FÅR ALDRIG SÄNKA ÄRENDESIDAN (KRAV-3). 3 s timeout per hämtning och
//      EN try/catch runt allt: saknad konfigfil, trasig JSON, stängd port,
//      HTTP-fel eller oparsebart svar ger samma sak — null, som blir
//      fallbacktexten i kortet. Fångsten omfattar hela uppslaget; en avvisad ny
//      läsning gör bara sitt eget fält null. Inget fel propagerar till sidan.
//   3. INGEN SKRIVNING. Fyra läsande actions ur CRM_UPPSLAG.
//      Vyn förblir ren läsyta; kortet är GET-renderat.
//   4. BARA REDOVISNINGENS ID (B-08). hamtaCrm slår upp en koppling bara när
//      källan är CRM_KALLA; en annan källa ger inget uppslag och ingen räkning.
//   5. En saknad valfri koppling skiljs från ett uppslag utan svar med en
//      läsrättsprövning utan innehållsläsning (FR-25, Story 9.5).
//   6. TILLÅTELSELISTOR. Tolkarna bygger nya objekt; mailtext, avsändare och
//      belopp förs aldrig vidare. Mailrubriken är bara ämnet före avgränsaren.
import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { config } from '../../config.js';
import { esc } from './mall.js';

/** FR-25, Story 9.5 AK 2: modul 2 säger öppet när den valfria kopplingen saknas. */
export const CRM_EJ_ANSLUTET = 'CRM är inte anslutet i den här installationen.';

/** Bara läsrätten prövas; inget innehåll läses, inget räknas och inga fel lämnar modulen. */
export async function crmKonfigurationFinns(sokvag: string = config.CRM_KONF_PATH): Promise<boolean> {
  try {
    await access(sokvag, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** FR-25: ett fast besked för en installation utan kopplingen. */
export function crmKortEjAnslutet(): string {
  return `<h2>CRM</h2><p class=notis>${esc(CRM_EJ_ANSLUTET)}</p>`;
}

// Den hårdkodade tabellen projekt -> organisationsnamn är BORTA härifrån.
//
// Den löste 173 av 339 ärenden och fanns i två kopior på två språk, utan
// något prov som band ihop dem. Framför allt var den namnbaserad, och ett
// namn är en PROXY för identitet: en exakt namnmatchning projekt ->
// organisation ger 3 träffar av 3 i dagens data, och EN av dem är fel.
// CRM-posten Hermes är arkiverad, har noll interaktioner och noll personer;
// namnmatchningen hade knutit 33 ärenden till den tomma posten och aldrig
// sagt ett ord om saken.
//
// Kopplingen bor nu i projects.kund_id (migration 0012), och kund_id är id:t i
// det system som projects.kund_kalla anger (B-08). Bara när källan är CRM_KALLA
// är id:t redovisningens customers.id, och bara då görs uppslaget (invariant 4).
// Vägen är därmed ett ID hela vägen:
//   ärende -> projects.kund_id med källan CRM_KALLA -> relationsradens customer_id
//   -> organisationen.
// Organisationens NAMN hämtas ur svaret; det gissas aldrig fram härifrån.

// ---- Konfiguration och anrop ----------------------------------------------

const TIMEOUT_MS = 3_000;
const TTL_OK_MS = 5 * 60_000;
const TTL_FEL_MS = 30_000;

/** Organisationens sida i redovisningens vy: /app/c/<companyId>/relations/<orgId>. */
export const CRM_VY_BAS = 'https://david-brain.tail743706.ts.net:8444';

/** D-3, D-4 (Story 11.8): de fyra beslutade läsningarna och deras fasta indata. */
export const CRM_UPPSLAG = Object.freeze({
  relation: Object.freeze({ action: 'crm_relation_state', indata: Object.freeze({}) }),
  ataganden: Object.freeze({ action: 'list_crm_commitments', indata: Object.freeze({ status: 'open' }) }),
  uppdrag: Object.freeze({ action: 'list_projects', indata: Object.freeze({}) }),
  mail: Object.freeze({ action: 'get_crm_thread', indata: Object.freeze({ filter: 'kontakt', limit: 60 }) }),
});

type Crmaction = (typeof CRM_UPPSLAG)[keyof typeof CRM_UPPSLAG]['action'];
const actionraknare: Record<Crmaction, number> = {
  crm_relation_state: 0, list_crm_commitments: 0, list_projects: 0, get_crm_thread: 0,
};

/** En kopia så att instrumenteringen inte kan ändras av anroparen. */
export function crmAnropPerAction(): Record<Crmaction, number> {
  return { ...actionraknare };
}

interface Konf {
  bas: string;
  bolag: string;
  token: string;
}

function strang(varde: unknown): string | null {
  return typeof varde === 'string' && varde !== '' ? varde : null;
}

function objekt(varde: unknown): Record<string, unknown> | null {
  return typeof varde === 'object' && varde !== null ? (varde as Record<string, unknown>) : null;
}

/** Samma tre värden och samma väg genom filen som crm_ingest.redovisning(). */
async function lasKonf(): Promise<Konf> {
  const rot = objekt(JSON.parse(await readFile(config.CRM_KONF_PATH, 'utf8')));
  const env = objekt(objekt(objekt(rot?.['mcpServers'])?.['redovisning'])?.['env']);
  const bas = strang(env?.['REDOVISNING_API_URL']);
  const bolag = strang(env?.['REDOVISNING_COMPANY_ID']);
  const token = strang(env?.['REDOVISNING_AGENT_TOKEN']);
  // Felet nämner bara VILKEN nyckel som fattas — aldrig något värde.
  if (!bas || !bolag || !token) throw new Error('ofullständig CRM-konfiguration');
  return { bas: bas.replace(/\/+$/, ''), bolag, token };
}

// Räknare för hämtningar (KRAV-6e). Ren instrumentering: testet kan se att
// cachen håller utan att någon HTTP-mock införs.
let anropsraknare = 0;

export function crmAnrop(): number {
  return anropsraknare;
}

/** POST <bas>/api/companies/<bolag>/actions/<action> — samma mönster som portfolj.py. */
async function anropa(konf: Konf, action: Crmaction, input: unknown): Promise<unknown> {
  actionraknare[action] += 1;
  const svar = await fetch(`${konf.bas}/api/companies/${konf.bolag}/actions/${action}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${konf.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!svar.ok) throw new Error(`HTTP ${svar.status}`);
  return objekt(await svar.json())?.['result'];
}

// ---- Läget ----------------------------------------------------------------

export interface Relation {
  organization_id: string;
  /** Organisationens namn SOM CRM SÄGER att det är. Aldrig vårt eget. */
  name: string;
  status: string;
  last_contact_at: string | null;
  days_silent: number | null;
}

export interface Atagande {
  direction: string;
  body: string;
  due_date: string | null;
}

export interface Mailtrad {
  id: string;
  rubrik: string;
  datum: string | null;
  privat: boolean;
  lank: string;
}

export interface Kunduppdrag {
  id: string;
  namn: string;
  status: string | null;
  lank: string;
}

export interface Crmlista<T> {
  poster: T[];
  okanda: number;
}

export interface CrmLage {
  bolag: string;
  /** null = organisationen är mappad men finns ännu inte i CRM. */
  relation: Relation | null;
  ataganden: Atagande[];
  mailtradar: Crmlista<Mailtrad> | null;
  uppdrag: Crmlista<Kunduppdrag> | null;
}

function somRelation(rad: unknown, kundId: string): Relation | null {
  const r = objekt(rad);
  // ID mot ID. Raden med rätt customer_id är rätt rad även om namnet
  // stavas om i CRM i morgon.
  if (r === null || strang(r['customer_id']) !== kundId) return null;
  const id = strang(r['organization_id']);
  const namn = strang(r['name']);
  if (id === null || namn === null) return null;
  return {
    organization_id: id,
    name: namn,
    status: strang(r['status']) ?? 'okänd',
    last_contact_at: strang(r['last_contact_at']),
    days_silent: typeof r['days_silent'] === 'number' ? r['days_silent'] : null,
  };
}

function somAtaganden(ra: unknown, orgId: string): Atagande[] {
  if (!Array.isArray(ra)) return [];
  const ut: Atagande[] = [];
  for (const rad of ra) {
    const a = objekt(rad);
    if (a === null || strang(a['organization_id']) !== orgId) continue;
    const body = strang(a['body']);
    if (body === null) continue;
    ut.push({
      direction: strang(a['direction']) ?? '',
      body,
      due_date: strang(a['due_date']),
    });
  }
  return ut;
}

/** Bara mailkontaktpunkter ur Gmail med ett avskiljbart ämne får en rad på kortet. */
export function somMailtradar(rader: unknown, relation: Relation, bolag: string): Crmlista<Mailtrad> | null {
  if (!Array.isArray(rader)) return null;
  const ut: Crmlista<Mailtrad> = { poster: [], okanda: 0 };
  const lank = `${CRM_VY_BAS}/app/c/${encodeURIComponent(bolag)}/relations/${encodeURIComponent(relation.organization_id)}`;
  for (const rad of rader) {
    const r = objekt(rad);
    if (r === null || r['kind'] !== 'interaction' || r['tag'] !== 'email') continue;
    const id = strang(r['ref_id']);
    const titel = strang(r['title']);
    const avgransare = titel?.indexOf(' —') ?? -1;
    const rubrik = titel !== null && avgransare >= 0 ? titel.slice(0, avgransare).trim() : '';
    if (id === null || r['source_system'] !== 'gmail' || rubrik === '' || titel?.trimStart().startsWith('—')) {
      ut.okanda += 1;
      continue;
    }
    const at = r['at'];
    const datum = typeof at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at)
      ? at.slice(0, 10) : null;
    ut.poster.push({ id, rubrik, datum, privat: false, lank });
  }
  return ut;
}

/** ID mot ID, med en tillåtelselista som lämnar alla belopp utanför. */
export function somKunduppdrag(rader: unknown, kundId: string, bolag: string): Crmlista<Kunduppdrag> | null {
  if (!Array.isArray(rader)) return null;
  const ut: Crmlista<Kunduppdrag> = { poster: [], okanda: 0 };
  for (const rad of rader) {
    const r = objekt(rad);
    if (r === null || r['customer_id'] !== kundId) continue;
    const id = strang(r['id']);
    const namn = strang(r['name']);
    if (id === null || namn === null) {
      ut.okanda += 1;
      continue;
    }
    const lank = `${CRM_VY_BAS}/app/c/${encodeURIComponent(bolag)}/projects/${encodeURIComponent(id)}`;
    ut.poster.push({ id, namn, status: strang(r['status']), lank });
  }
  return ut;
}

/** Även ett delvis misslyckat uppslag ska prövas igen efter 30 s. */
export function cachetid(lage: CrmLage | null): number {
  return lage === null || lage.mailtradar === null || lage.uppdrag === null ? TTL_FEL_MS : TTL_OK_MS;
}

interface Post {
  tid: number;
  lage: CrmLage | null;
}

// KRAV-4: in-memory per organisation. Lyckat svar lever 5 min; ett FEL cachas i
// 30 s — annars kostar en nedlagd redovisning 3 s timeout på varje sidladdning,
// men återhämtningen prövas ändå snabbt igen. Ingen persistens.
const cache = new Map<string, Post>();

/** Nollställer cachen. Finns för testerna, precis som nollstallIndex() i dokument.ts. */
export function nollstallCrmCache(): void {
  cache.clear();
  anropsraknare = 0;
  for (const action of Object.keys(actionraknare) as Crmaction[]) actionraknare[action] = 0;
}

/** B-08: den enda källa vars kund_id CRM-uppslaget kan tolka (redovisningens customers.id). */
export const CRM_KALLA = 'redovisning';

/**
 * B-08 (Story 6.1): kopplingen som uppslaget avgör på — id:t och systemet det hör till. Ett bart
 * id går inte att lämna, så ingen anropare kan glömma källan.
 */
export interface CrmKoppling {
  readonly kund_id: string | null;
  readonly kund_kalla: string | null;
}

/**
 * KRAV-3: hämtar läget för EN organisation och kan aldrig kasta. `null` betyder
 * "gick inte just nu" — orsaken kastas medvetet bort, för den kan bära
 * konfigurationsdetaljer och hör inte hemma i en läsyta.
 *
 * B-08 (FR-26, Story 6.1): `undefined` betyder "inget uppslag". Det gäller en
 * okopplad koppling och en koppling vars källa inte är exakt CRM_KALLA: ett id
 * i ett annat system tolkas aldrig som redovisningens. Villkoret står först,
 * före cachen och räknaren, så en annan källa varken räknas eller cachas.
 */
export async function hamtaCrm(koppling: CrmKoppling): Promise<CrmLage | null | undefined> {
  if (koppling.kund_id === null || koppling.kund_kalla !== CRM_KALLA) return undefined;
  const kundId = koppling.kund_id;
  const nu = Date.now();
  const post = cache.get(kundId);
  if (post && nu - post.tid < cachetid(post.lage)) return post.lage;

  let lage: CrmLage | null = null;
  try {
    anropsraknare += 1;
    const konf = await lasKonf();
    // Steg 1 inväntar även avvisade läsningar; bara de nya fälten får fallera var för sig.
    const [relationer, ataganden, uppdrag] = await Promise.allSettled([
      anropa(konf, CRM_UPPSLAG.relation.action, CRM_UPPSLAG.relation.indata),
      anropa(konf, CRM_UPPSLAG.ataganden.action, CRM_UPPSLAG.ataganden.indata),
      anropa(konf, CRM_UPPSLAG.uppdrag.action, CRM_UPPSLAG.uppdrag.indata),
    ]);
    if (relationer.status === 'rejected' || ataganden.status === 'rejected') {
      throw new Error('CRM-uppslaget kunde inte läsas');
    }
    const relation =
      (Array.isArray(relationer.value) ? relationer.value : [])
        .map((rad) => somRelation(rad, kundId))
        .find((r): r is Relation => r !== null) ?? null;
    let mailtradar: Crmlista<Mailtrad> | null = { poster: [], okanda: 0 };
    // Steg 2 kräver organisationens identitet ur relationsraden.
    if (relation !== null) {
      const [mail] = await Promise.allSettled([
        anropa(konf, CRM_UPPSLAG.mail.action, {
          ...CRM_UPPSLAG.mail.indata, organization_id: relation.organization_id,
        }),
      ]);
      mailtradar = mail.status === 'rejected' ? null : somMailtradar(mail.value, relation, konf.bolag);
    }
    lage = {
      bolag: konf.bolag,
      relation,
      // Åtagandena filtreras på identiteten ur relationsraden, aldrig på namn.
      ataganden: relation === null ? [] : somAtaganden(ataganden.value, relation.organization_id),
      uppdrag: uppdrag.status === 'rejected' ? null : relation === null
        ? { poster: [], okanda: 0 } : somKunduppdrag(uppdrag.value, kundId, konf.bolag),
      mailtradar,
    };
  } catch {
    lage = null;
  }
  cache.set(kundId, { tid: nu, lage });
  return lage;
}

// ---- Kortet ----------------------------------------------------------------

const RIKTNING: Record<string, string> = {
  we_owe: 'vi lovade',
  they_owe: 'de lovade',
};

/** KRAV-2: allt dynamiskt genom esc() (etapp 2a KRAV-6). Tokenet finns inte här. */
export function crmKort(lage: CrmLage | null): string {
  // Ingen rubrik med organisationsnamn innan vi VET namnet. Både felvägen
  // och den okopplade vägen säger bara 'CRM' - att skriva ut ett namn vi
  // hämtat ur en egen tabell vore att påstå något vi inte vet.
  if (lage === null) {
    return '<h2>CRM</h2><p class=notis>CRM-data ej tillgänglig just nu.</p>';
  }
  if (lage.relation === null) {
    return '<h2>CRM</h2><p class=notis>Kunden finns ännu inte i CRM.</p>';
  }
  const rubrik = `<h2>CRM — ${esc(lage.relation.name)}</h2>`;

  const r = lage.relation;
  const meta = [
    r.status,
    r.last_contact_at ? `senaste kontakt ${r.last_contact_at.slice(0, 10)}` : 'ingen kontakt noterad',
    r.days_silent === null ? null : `tyst i ${r.days_silent} dagar`,
  ]
    .filter((d): d is string => d !== null)
    .join(' · ');

  const ataganden = lage.ataganden
    .map(
      (a) =>
        '<li class=rad><div class=huvud>' +
        `<span>${esc(RIKTNING[a.direction] ?? a.direction)}</span>` +
        (a.due_date ? `<span>senast ${esc(a.due_date)}</span>` : '') +
        `</div><div class=text>${esc(a.body)}</div></li>`,
    )
    .join('');

  const lank =
    `${CRM_VY_BAS}/app/c/${encodeURIComponent(lage.bolag)}` +
    `/relations/${encodeURIComponent(r.organization_id)}`;

  return (
    rubrik +
    `<p class=summering>${esc(meta)}</p>` +
    (ataganden
      ? `<ul class=lista role=list>${ataganden}</ul>`
      : '<p class=notis>Inga öppna åtaganden.</p>') +
    `<p><a href="${esc(lank)}">Öppna i CRM</a></p>`
  );
}
