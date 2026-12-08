/** Source policy for web_grounding_enterprise: its prompt, which leans on the AWMF register and
 * its societies, how the model's source list is checked against the real search results, and how
 * the answer is rendered. */

const SOURCE_BLOCK_MARKER = '[[QUELLEN]]';

/** Models write `https://www.awmf.org/...` as often as `awmf.org`; both mean the host. */
function normalizeDomain(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .split(/[/?#]/)[0]
    .replace(/^www\./, '');
}

const HOSTNAME = /^(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}$/u;
const YEAR = /^(?:\d{4}|-)$/;
const COUNTRY = /^(?:[A-Za-z]{2}|-)$/;

/** Label-aware suffix match, so `awmf.org` covers `register.awmf.org` but not `fake-awmf.org`. */
function domainMatches(domain, listed) {
  return domain === listed || domain.endsWith(`.${listed}`);
}

function domainList(value, field) {
  if (!Array.isArray(value) || value.some((d) => typeof d !== 'string' || !d.trim())) {
    throw new Error(`Grounding source config: "${field}" must be a list of domains.`);
  }
  return value.map(normalizeDomain);
}

/** The exclusion list comes from the grounding-sources ConfigMap (terraform
 * `grounding_exclude_domains`); a malformed one fails loudly, a missing one is empty. */
function parsePolicyConfig(raw) {
  const excluded = raw?.excludeDomains;
  return { excludeDomains: excluded === undefined ? [] : domainList(excluded, 'excludeDomains') };
}

/** Same block for every search, so the source parsing reads either prompt. Year and country feed
 * the notices the tool adds; the agent never sees the block. */
const SOURCE_BLOCK_INSTRUCTIONS = [
  `Beende die Antwort IMMER mit ${SOURCE_BLOCK_MARKER} und danach einer Zeile pro Quelle,`,
  'Felder durch | getrennt, ohne weitere Zeichen:',
  'Nummer (1, 2, 3 …)|Domain|Jahr oder -|Land des Herausgebers als ISO-Code (DE, AT, US …) oder -|Kurzbeschreibung',
];

/** The answer goes to the user nearly verbatim, so it is shaped here rather than by the agent. */
const GAP_INSTRUCTION =
  'Liefert die Suche zu einem Teil der Frage nichts, schreibe „Die Websuche hat zu [Aspekt] keine ' +
  'Angabe geliefert.“ und behaupte nie, eine Stelle äußere sich nicht.';

const GENERAL_STYLE = [
  'Schreibe knapp, Kernaussage zuerst, ohne Wiederholungen. Nenne im Text keine Dokumenttitel,',
  'DOI, PMID oder Links.',
  GAP_INSTRUCTION,
];

const CLINICAL_STYLE = [
  'Schreibe knapp und sachlich, Kernaussage zuerst, ohne Wiederholungen; bei Überblicksfragen',
  'höchstens etwa 300 Wörter und am Ende ein Angebot, einzelne Punkte zu vertiefen. Immer bleiben:',
  'jede Dosierung mit ihrer Bedingung, Voraussetzungen, Ausnahmen, Kontraindikationen,',
  'Warnhinweise, Definitionen und Hinweise auf Stand oder Off-label-Gebrauch.',
  'Nenne im Text keine Dokumenttitel, Leitlinienklassen (S1, S2k, S3), Register-, Heft- oder',
  'Bulletinnummern, PMID, DOI, Erscheinungsjahre von Quellen, Seitenzahlen oder Links. Für eine',
  'AWMF-Leitlinie schreibe „laut AWMF-Leitlinie“; andere Stellen wie STIKO, ERC oder DGN nennst du.',
  'Keine Einleitung wie „laut den einschlägigen Leitlinien“, nicht „offiziell“ oder „geprüft“.',
  'Dosierungen, Schwellen- und Grenzwerte nur, wenn eine Leitlinie, Fachinformation, Behörde oder',
  'Fachpublikation sie belegt. Stützen sie nur Apotheken, Praxen, Shops, Ratgeber- oder',
  'Lernportale, lass sie weg und schreibe am Ende des Abschnitts „Weitere Angaben bitte der',
  'Fachinformation entnehmen.“ Gelten Angaben nur für eine Gruppe (etwa Kinder), nenne sie.',
  GAP_INSTRUCTION,
];

/** No medical wording at all: Gemini otherwise opens with "keine medizinische Fragestellung". */
function buildGeneralPrompt(query) {
  return [
    'Beantworte die Frage auf Basis einer Websuche. Stütze die Antwort ausschließlich auf',
    'tatsächlich gefundene Quellen und belege Aussagen im Text mit [n]. Bevorzuge offizielle',
    'und seriöse Quellen. Schreibe nur die Antwort, ohne einzuordnen, um welche Art von',
    'Frage es sich handelt.',
    '',
    ...GENERAL_STYLE,
    '',
    ...SOURCE_BLOCK_INSTRUCTIONS,
    '',
    `Frage: ${query}`,
  ].join('\n');
}

/** Points the web search at the AWMF register and its societies first; other sources fill gaps.
 * Only a question the agent marks `medical: false` gets the general prompt. */
function buildGroundingPrompt(query, { medical } = {}) {
  if (medical === false) {
    return buildGeneralPrompt(query);
  }
  return [
    'Beantworte die medizinische Frage auf Basis einer Websuche. Stütze die Antwort',
    'ausschließlich auf tatsächlich gefundene Quellen und belege Aussagen im Text mit [n].',
    '',
    'Bevorzuge in dieser Reihenfolge: Leitlinien medizinischer Fachgesellschaften',
    '(z. B. AWMF, ESC, ERN), regulatorische und HTA-Quellen (z. B. G-BA, IQWiG, BfArM,',
    'EMA, RKI), systematische Übersichtsarbeiten und Metaanalysen, Studien in',
    'peer-reviewten Fachzeitschriften. Meide Patientenportale, Blogs und kommerzielle Seiten.',
    'Wenn nur schwache Quellen verfügbar sind, antworte trotzdem, weise aber ausdrücklich',
    'darauf hin, dass belastbare Evidenz fehlt.',
    '',
    'Suche zuerst nach der passenden Leitlinie im AWMF-Leitlinienregister (register.awmf.org)',
    'und nach Veröffentlichungen der AWMF-Fachgesellschaften und stütze die Antwort vorrangig',
    'darauf. Ergänze andere Quellen nur, wo diese nichts dazu sagen.',
    // Google attaches sources to a "no guideline exists" sentence too, which makes it look backed.
    'Findest du dort keine passende Leitlinie, schreibe nicht, dass es keine gibt, sondern',
    'beantworte die Frage mit den gefundenen Quellen.',
    '',
    ...CLINICAL_STYLE,
    '',
    ...SOURCE_BLOCK_INSTRUCTIONS,
    '',
    `Frage: ${query}`,
  ].join('\n');
}

/** Each distinct host the search actually returned, in order of first appearance. */
function resultDomains(chunks) {
  const hosts = (chunks ?? []).map((c) =>
    normalizeDomain((c.web ?? c.retrievedContext ?? {}).domain),
  );
  return [...new Set(hosts.filter((h) => HOSTNAME.test(h)))];
}

function parseSourceBlock(text) {
  const raw = String(text ?? '');
  const at = raw.lastIndexOf(SOURCE_BLOCK_MARKER);
  if (at < 0) {
    return { body: raw.trim(), sources: null };
  }

  const sources = raw
    .slice(at + SOURCE_BLOCK_MARKER.length)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('```'))
    .map((line) => line.split('|').map((field) => field.trim()))
    .filter((fields) => fields.length >= 2 && HOSTNAME.test(normalizeDomain(fields[1])))
    .map(([n, domain, ...rest], i) => {
      // Models drift from the format, e.g. slipping in an extra field, so locate the year.
      const y = rest.findIndex((field) => YEAR.test(field));
      const afterYear = y >= 0 ? rest.slice(y + 1) : rest;
      const hasLand = y >= 0 && COUNTRY.test(afterYear[0] ?? '');
      return {
        // `1.1.1`-style numbers would all parse as 1; only a plain integer counts.
        n: /^\d+$/.test(n) ? Number(n) : i + 1,
        domain: normalizeDomain(domain),
        jahr: y >= 0 && rest[y] !== '-' ? rest[y] : null,
        land: hasLand && afterYear[0] !== '-' ? afterYear[0].toUpperCase() : null,
        beschreibung: (hasLand ? afterYear.slice(1) : afterYear).join('|').trim() || null,
      };
    });

  return { body: raw.slice(0, at).trim(), sources: sources.length ? sources : null };
}

/** A named source the search never returned is dropped as fabricated; an unnamed result
 * stays only if the answer is attributed to it. Entries carry Google's domain, not the model's. */
function mergeSources({ sources, chunks, supports }) {
  const results = (chunks ?? [])
    .map((c) => c.web ?? c.retrievedContext ?? {})
    .map((w, index) => ({ domain: normalizeDomain(w.domain), uri: w.uri, index, claimed: false }))
    .filter((r) => HOSTNAME.test(r.domain));
  const used = new Set((supports ?? []).flatMap((s) => s.groundingChunkIndices ?? []));

  const named = [];
  const dropped = [];
  const entryOf = new Map();

  for (const s of sources ?? []) {
    const matching = results.filter(
      (r) => domainMatches(r.domain, s.domain) || domainMatches(s.domain, r.domain),
    );
    if (!matching.length) {
      dropped.push(s);
      entryOf.set(s.n, null);
      continue;
    }
    // Prefer an unclaimed result so two pages from one domain keep their own links;
    // with none left, the citation repeats a page that is already listed.
    const fresh = matching.find((r) => !r.claimed);
    if (!fresh) {
      entryOf.set(s.n, named.find((e) => e.uri === matching[0].uri) ?? null);
      continue;
    }
    fresh.claimed = true;
    const entry = {
      domain: fresh.domain,
      uri: fresh.uri,
      jahr: s.jahr,
      land: s.land ?? null,
      beschreibung: s.beschreibung,
    };
    named.push(entry);
    entryOf.set(s.n, entry);
  }

  const unnamed = [];
  const seen = new Set(named.map((e) => e.uri));
  for (const r of results) {
    if (r.claimed || seen.has(r.uri) || !used.has(r.index)) {
      continue;
    }
    seen.add(r.uri);
    unnamed.push({ domain: r.domain, uri: r.uri, jahr: null, land: null, beschreibung: null });
  }

  const entries = [...named, ...unnamed];
  const numbering = new Map([...entryOf].map(([n, e]) => [n, e ? entries.indexOf(e) + 1 : null]));
  return { entries, dropped, numbering };
}

const CITATION_MARKER = /\s*\[(\d+(?:\s*,\s*\d+)*)\]/g;
const LEADING_MARKER = /^\s*\[\d+(?:\s*,\s*\d+)*\]/;
const TRAILING_PUNCTUATION = /[.,;:!?)»"”]/;
/** A bold or italic marker that closes the passage; an anchor in front of it breaks the emphasis. */
const CLOSING_EMPHASIS = /^[*_]+(?=\s|$|[.,;:!?)»"”])/;

/** Vertex reports segment offsets as UTF-8 bytes; JS strings index UTF-16 code units. */
function charIndexAt(text, byteOffset) {
  return Buffer.from(text, 'utf8').subarray(0, byteOffset).toString('utf8').length;
}

/** Trusts the byte offset only when it lands on the segment's own text, else finds the text. */
function segmentRange(text, segment) {
  const passage = segment?.text ?? '';
  if (!passage) {
    return null;
  }
  if (segment.endIndex != null) {
    const end = charIndexAt(text, segment.endIndex);
    if (text.slice(end - passage.length, end) === passage) {
      return { start: end - passage.length, end };
    }
  }
  const at = text.indexOf(passage);
  return at < 0 ? null : { start: at, end: at + passage.length };
}

/** Nested spans citing one source collapse into their outermost end. */
function mergedEnds(ranges) {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || b.end - a.end);
  const ends = [];
  let current = null;
  for (const range of sorted) {
    if (current && range.start < current.end) {
      current.end = Math.max(current.end, range.end);
      continue;
    }
    current = { ...range };
    ends.push(current);
  }
  return ends.map((range) => range.end);
}

/** An anchor goes after the model's own marker, the sentence's punctuation and a closing emphasis. */
function snapPast(text, position, limit) {
  let at = position;
  for (;;) {
    const rest = text.slice(at, limit);
    const marker = LEADING_MARKER.exec(rest);
    const emphasis = CLOSING_EMPHASIS.exec(rest);
    if (marker) {
      at += marker[0].length;
    } else if (at < limit && TRAILING_PUNCTUATION.test(text[at])) {
      at += 1;
    } else if (emphasis) {
      at += emphasis[0].length;
    } else {
      return at;
    }
  }
}

/** Plain-text anchors such as `[turn0search0, turn0search1]`, which the client shows as chips.
 * Gemini sometimes breaks off when it has to copy a private-use anchor character and searches again. */
function anchorFor(entryIndices, turn) {
  const ids = [...entryIndices].sort((a, b) => a - b).map((index) => `turn${turn}search${index}`);
  return `[${ids.join(', ')}]`;
}

/** The answer body with a LibreChat citation anchor behind every passage Google attributes to a
 * kept source, numbered like the source list; the model's own `[n]` markers are dropped. */
function anchorClaims({ text, supports, chunks, entries, numbering, turn = 0 }) {
  const raw = String(text ?? '');
  const blockAt = raw.lastIndexOf(SOURCE_BLOCK_MARKER);
  const bodyEnd = blockAt < 0 ? raw.length : blockAt;
  const entryOfChunk = (chunks ?? []).map((c) =>
    entries.findIndex((e) => e.uri === (c.web ?? c.retrievedContext ?? {}).uri),
  );

  const rangesByEntry = new Map();
  for (const support of supports ?? []) {
    const range = segmentRange(raw, support.segment);
    if (!range || range.end > bodyEnd) {
      continue;
    }
    for (const chunkIndex of support.groundingChunkIndices ?? []) {
      const entryIndex = entryOfChunk[chunkIndex];
      if (entryIndex == null || entryIndex < 0) {
        continue;
      }
      rangesByEntry.set(entryIndex, [...(rangesByEntry.get(entryIndex) ?? []), range]);
    }
  }

  const anchorsAt = new Map();
  for (const [entryIndex, ranges] of rangesByEntry) {
    for (const end of mergedEnds(ranges)) {
      const at = snapPast(raw, end, bodyEnd);
      anchorsAt.set(at, (anchorsAt.get(at) ?? new Set()).add(entryIndex));
    }
  }

  // Same rule as the source numbering: `[2023]` is not a citation.
  const markers = new Map();
  for (const m of raw.slice(0, bodyEnd).matchAll(CITATION_MARKER)) {
    const numbers = m[1].split(',').map((n) => Number.parseInt(n, 10));
    if (numbers.every((n) => numbering?.has(n))) {
      markers.set(m.index, m.index + m[0].length);
    }
  }

  let out = '';
  for (let i = 0; i <= bodyEnd; ) {
    if (anchorsAt.has(i)) {
      const before = out && !/\s$/.test(out) ? ' ' : '';
      const after = i < bodyEnd && !/\s/.test(raw[i]) ? ' ' : '';
      out += `${before}${anchorFor(anchorsAt.get(i), turn)}${after}`;
    }
    if (markers.has(i)) {
      i = markers.get(i);
      continue;
    }
    if (i < bodyEnd) {
      out += raw[i];
    }
    i += 1;
  }
  return out.trim();
}

/** Identifiers the prompt forbids but models still write; the year stays, it may be content. */
const IDENTIFIERS = [
  /[ \t]*(?:doi:?\s*|https?:\/\/(?:dx\.)?doi\.org\/)10\.\d{4,9}\/[^\s)\]]+/gi,
  /[ \t]*PMID:?\s*\d{5,9}/gi,
  /[ \t]*(?:AWMF[- ]?)?(?:Register-?(?:nummer)?|Reg\.?-?\s?Nr\.?)\s*:?\s*\d{3}[-–/]\d{3}[A-Za-z]{0,2}/gi,
  /[ \t]*https?:\/\/[^\s)\]]*[^\s)\].,;:!?]/g,
];
const MARKDOWN_LINK = /\[([^\]]+)\]\(https?:[^)\s]+\)/g;

/** Links and catalogue numbers out of the answer text, then the brackets and commas they leave
 * behind; anchors are never touched. */
function scrubIdentifiers(body) {
  let out = String(body ?? '').replace(MARKDOWN_LINK, '$1');
  for (const pattern of IDENTIFIERS) {
    out = out.replace(pattern, '');
  }
  return out
    .replace(/[ \t]*\(\s*[,;]?\s*\)/g, '')
    .replace(/\s*[,;]\s*\)/g, ')')
    .replace(/\(\s*[,;]\s*/g, '(')
    .replace(/[ \t]+([.,;:])/g, '$1')
    .trim();
}

const STAND_NOTE = 'Die gefundenen Angaben geben möglicherweise nicht den aktuellen Stand wieder.';
const STIKO_NOTE = 'Maßgeblich ist das jeweils aktuelle Epidemiologische Bulletin der STIKO.';
const OUTDATED = /\b(?:abgelaufen|in Überarbeitung|wird (?:derzeit |aktuell )?überarbeitet)/i;
const VACCINATION = /impf|stiko|vakzin|vaccin/i;
const ANCHORED_ENTRY = /turn\d+search(\d+)/g;
const regionNames = new Intl.DisplayNames(['de'], { type: 'region' });

/** The model's country field, else the domain's country-code TLD (`.gov` is a US domain). */
function countryOf(entry) {
  if (entry.land) {
    return entry.land;
  }
  const tld = entry.domain.split('.').pop();
  if (tld === 'gov' || tld === 'mil') {
    return 'US';
  }
  if (/^[a-z]{2}$/.test(tld)) {
    return tld === 'uk' ? 'GB' : tld.toUpperCase();
  }
  return null;
}

function regionName(code) {
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}

/** Sentences the user must read with the answer: outdated or foreign sources, and the STIKO
 * bulletin for vaccinations. Only sources the answer is anchored to count. */
function answerNotices({ body, entries, query, now = new Date() }) {
  const text = String(body ?? '');
  const anchored = [...new Set([...text.matchAll(ANCHORED_ENTRY)].map((m) => Number(m[1])))]
    .map((index) => entries?.[index])
    .filter(Boolean);
  const year = now.getFullYear();

  const notices = [];
  const old = anchored.some((e) => /^\d{4}$/.test(e.jahr ?? '') && year - Number(e.jahr) >= 4);
  if (old || OUTDATED.test(text)) {
    notices.push(STAND_NOTE);
  }

  const foreign = [
    ...new Set(
      anchored.map(countryOf).filter((code) => code && !['DE', 'EU', 'INT'].includes(code)),
    ),
  ];
  if (foreign.length) {
    notices.push(
      `Ein Teil der Angaben stammt aus Quellen aus dem Ausland (${foreign.map(regionName).join(', ')}); ` +
        'Zulassung und Empfehlungen können in Deutschland abweichen.',
    );
  }

  return { lead: notices, end: VACCINATION.test(`${query ?? ''} ${text}`) ? [STIKO_NOTE] : [] };
}

/** Lead notices follow the first paragraph that is not a heading; closing ones end the text. */
function withNotices(body, { lead = [], end = [] } = {}) {
  const blocks = String(body ?? '').split(/\n{2,}/);
  if (lead.length) {
    const first = blocks.findIndex((b) => b.trim() && !/^\s*#/.test(b));
    blocks.splice(first < 0 ? 0 : first + 1, 0, lead.join(' '));
  }
  if (end.length) {
    blocks.push(end.join(' '));
  }
  return blocks.join('\n\n').trim();
}

/** The source list as LibreChat citation data: only the domain and link Google returned, so a chip
 * reads `awmf.org` and never carries model-written year or description. */
function toOrganicSources(entries) {
  return entries.map((entry, i) => ({
    position: i + 1,
    link: entry.uri,
    title: entry.domain,
    attribution: entry.domain,
  }));
}

/** Never refuses: missing evidence is stated, not withheld. The source list is not repeated in
 * the text, since the Sources panel shows it from the artifact. */
function formatAnswer({ body, grounded }) {
  const parts = [];
  if (!grounded) {
    parts.push('WARNUNG: Diese Antwort ist nicht durch eine Websuche belegt.');
  }
  parts.push(body || 'Es wurde kein Antworttext zurückgegeben.');
  return parts.join('\n\n');
}

module.exports = {
  parsePolicyConfig,
  buildGroundingPrompt,
  resultDomains,
  parseSourceBlock,
  mergeSources,
  anchorClaims,
  scrubIdentifiers,
  answerNotices,
  withNotices,
  formatAnswer,
  toOrganicSources,
};
