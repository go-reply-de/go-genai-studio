const {
  parsePolicyConfig,
  parseSourceBlock,
  mergeSources,
  anchorClaims,
  scrubIdentifiers,
  answerNotices,
  withNotices,
  formatAnswer,
  buildGroundingPrompt,
} = require('./groundingPolicy');

const chunk = (domain, uri = `stub-${domain}`) => ({ web: { uri, title: domain, domain } });
const source = (n, domain) => ({ n, domain, jahr: '2023', beschreibung: 'x' });

describe('parsePolicyConfig', () => {
  test('passes a configured exclusion list through', () => {
    const policy = parsePolicyConfig({ excludeDomains: ['junk.example'] });

    expect(policy).toEqual({ excludeDomains: ['junk.example'] });
  });

  test('excludes nothing without a mounted config', () => {
    expect(parsePolicyConfig(null)).toEqual({ excludeDomains: [] });
  });

  test('normalises the configured hosts', () => {
    const policy = parsePolicyConfig({ excludeDomains: ['https://www.Junk.example/page'] });

    expect(policy.excludeDomains).toEqual(['junk.example']);
  });

  test('ignores the old tiers and source list of a mounted config', () => {
    const policy = parsePolicyConfig({
      tiers: [{ name: 'AWMF', domains: ['awmf.org'] }],
      sourceDomains: ['awmf.org', 'dgn.org'],
      excludeDomains: ['junk.example'],
    });

    expect(policy).toEqual({ excludeDomains: ['junk.example'] });
  });

  test('rejects an exclusion list that is not a list of domains', () => {
    expect(() => parsePolicyConfig({ excludeDomains: 'junk.example' })).toThrow(/excludeDomains/);
  });
});

describe('parseSourceBlock', () => {
  test('separates the answer from the trailing source block', () => {
    const text =
      'Thrombolyse bis 4,5 h [1].\n\n[[QUELLEN]]\n1|awmf.org|2023|S2e-Leitlinie Schlaganfall';

    expect(parseSourceBlock(text)).toEqual({
      body: 'Thrombolyse bis 4,5 h [1].',
      sources: [
        {
          n: 1,
          domain: 'awmf.org',
          jahr: '2023',
          land: null,
          beschreibung: 'S2e-Leitlinie Schlaganfall',
        },
      ],
    });
  });

  test('reports no sources when the model left the block out', () => {
    expect(parseSourceBlock('Nur Text.')).toEqual({ body: 'Nur Text.', sources: null });
  });

  test('reduces a URL written in place of a domain to its host', () => {
    const { sources } = parseSourceBlock(
      'A\n[[QUELLEN]]\n1|https://www.awmf.org/leitlinien/detail/030-046|2023|x',
    );

    expect(sources[0].domain).toBe('awmf.org');
  });

  test('reads a block wrapped in a code fence', () => {
    const { sources } = parseSourceBlock('A\n[[QUELLEN]]\n```\n1|rki.de|2024|STIKO\n```');

    expect(sources.map((s) => s.domain)).toEqual(['rki.de']);
  });

  test('treats a dash as an unknown year', () => {
    const { sources } = parseSourceBlock('A\n[[QUELLEN]]\n1|gelbe-liste.de|-|Datenbank');

    expect(sources[0]).toMatchObject({ jahr: null, beschreibung: 'Datenbank' });
  });

  test('finds the year even when the model inserts an extra field before it', () => {
    const { sources } = parseSourceBlock('A\n[[QUELLEN]]\n1|awmf.org|1|2023|S3');

    expect(sources[0]).toMatchObject({ jahr: '2023', beschreibung: 'S3' });
  });

  test('keeps a source whose line carries no year at all', () => {
    const { sources } = parseSourceBlock('A\n[[QUELLEN]]\n1|esur-cm.org|ESUR Guidelines');

    expect(sources[0]).toMatchObject({
      domain: 'esur-cm.org',
      jahr: null,
      beschreibung: 'ESUR Guidelines',
    });
  });

  test('numbers sources by position when the model writes section-style numbers', () => {
    const { sources } = parseSourceBlock('A\n[[QUELLEN]]\n1.1.1|awmf.org|2023\n1.2.1|rki.de|2024');

    expect(sources.map((s) => s.n)).toEqual([1, 2]);
  });

  test('reads the country that follows the year', () => {
    const { sources } = parseSourceBlock('A\n[[QUELLEN]]\n1|mayoclinic.org|2024|us|Ratgeber');

    expect(sources[0]).toMatchObject({ jahr: '2024', land: 'US', beschreibung: 'Ratgeber' });
  });

  test('treats a dash as an unknown country', () => {
    const { sources } = parseSourceBlock('A\n[[QUELLEN]]\n1|awmf.org|2023|-|S3');

    expect(sources[0]).toMatchObject({ land: null, beschreibung: 'S3' });
  });

  test('ignores a format template the model echoed back', () => {
    const { sources } = parseSourceBlock(
      'A\n[[QUELLEN]]\nNummer|Domain|Jahr oder -|Kurzbeschreibung\n1|rki.de|2024|STIKO',
    );

    expect(sources.map((s) => s.domain)).toEqual(['rki.de']);
  });
});

describe('mergeSources', () => {
  test('drops a cited source the search never returned', () => {
    const { entries, dropped } = mergeSources({
      sources: [source(1, 'awmf.org'), source(2, 'erfunden.de')],
      chunks: [chunk('awmf.org')],
    });

    expect(entries.map((e) => e.domain)).toEqual(['awmf.org']);
    expect(dropped.map((d) => d.domain)).toEqual(['erfunden.de']);
  });

  test('lists the domain the search returned, not the one the model wrote', () => {
    const { entries } = mergeSources({
      sources: [source(1, 'register.awmf.org')],
      chunks: [chunk('awmf.org')],
    });

    expect(entries[0]).toEqual({
      domain: 'awmf.org',
      uri: 'stub-awmf.org',
      jahr: '2023',
      land: null,
      beschreibung: 'x',
    });
  });

  test('keeps a search result the answer is attributed to, even when the model did not name it', () => {
    const { entries } = mergeSources({
      sources: [source(1, 'awmf.org')],
      chunks: [chunk('netdoktor.de'), chunk('awmf.org')],
      supports: [{ segment: { endIndex: 40, text: 'x' }, groundingChunkIndices: [0, 1] }],
    });

    expect(entries.map((e) => e.domain)).toEqual(['awmf.org', 'netdoktor.de']);
  });

  test('drops a search result that no passage of the answer is attributed to', () => {
    const { entries } = mergeSources({
      sources: [source(1, 'awmf.org')],
      chunks: [chunk('netdoktor.de'), chunk('awmf.org')],
      supports: [{ segment: { endIndex: 40, text: 'x' }, groundingChunkIndices: [1] }],
    });

    expect(entries.map((e) => e.domain)).toEqual(['awmf.org']);
  });

  test('links two cited pages from one domain to their own search results', () => {
    const { entries } = mergeSources({
      sources: [source(1, 'doccheck.com'), source(2, 'doccheck.com')],
      chunks: [chunk('doccheck.com', 'stub-1'), chunk('doccheck.com', 'stub-2')],
    });

    expect(entries.map((e) => e.uri)).toEqual(['stub-1', 'stub-2']);
  });

  test('merges repeated citations of one search result into a single entry', () => {
    const { entries, numbering } = mergeSources({
      sources: [source(1, 'doccheck.com'), source(2, 'doccheck.com')],
      chunks: [chunk('doccheck.com', 'stub-1')],
    });

    expect(entries.map((e) => e.uri)).toEqual(['stub-1']);
    expect([...numbering]).toEqual([
      [1, 1],
      [2, 1],
    ]);
  });

  test('keeps the order in which the answer cites its sources', () => {
    const { entries, numbering } = mergeSources({
      sources: [source(1, 'esur-cm.org'), source(2, 'rki.de')],
      chunks: [chunk('rki.de'), chunk('esur-cm.org')],
    });

    expect(entries.map((e) => e.domain)).toEqual(['esur-cm.org', 'rki.de']);
    expect([...numbering]).toEqual([
      [1, 1],
      [2, 2],
    ]);
  });

  test('numbers kept sources consecutively and maps dropped ones to nothing', () => {
    const { numbering } = mergeSources({
      sources: [source(1, 'awmf.org'), source(2, 'erfunden.de'), source(3, 'rki.de')],
      chunks: [chunk('awmf.org'), chunk('rki.de')],
    });

    expect([...numbering]).toEqual([
      [1, 1],
      [2, null],
      [3, 2],
    ]);
  });
});

describe('anchorClaims', () => {
  const bytes = (s) => Buffer.byteLength(s, 'utf8');
  /** A grounding support located the way Vertex reports it: UTF-8 byte offsets plus the text. */
  const supportFor = (text, passage, groundingChunkIndices, from = 0) => {
    const at = text.indexOf(passage, from);
    return {
      segment: {
        startIndex: bytes(text.slice(0, at)),
        endIndex: bytes(text.slice(0, at + passage.length)),
        text: passage,
      },
      groundingChunkIndices,
    };
  };
  const entry = (domain) => ({ domain, uri: `stub-${domain}`, jahr: null, beschreibung: null });

  test('puts an anchor behind each passage Google attributes to a kept source', () => {
    const text =
      'Bis 4,5 h nach Symptombeginn [1]. Danach nicht [1].\n[[QUELLEN]]\n1|awmf.org|2023|S2e';

    const body = anchorClaims({
      text,
      supports: [supportFor(text, 'Bis 4,5 h nach Symptombeginn', [0])],
      chunks: [chunk('awmf.org')],
      entries: [entry('awmf.org')],
      numbering: new Map([[1, 1]]),
      turn: 2,
    });

    expect(body).toBe('Bis 4,5 h nach Symptombeginn. [turn2search0] Danach nicht.');
  });

  test('keeps bold text intact when the passage ends inside it', () => {
    const text = '**Schleifendiuretika (bei erhaltener Nierenfunktion):** Furosemid i.v.';

    const body = anchorClaims({
      text,
      supports: [supportFor(text, 'Schleifendiuretika (bei erhaltener Nierenfunktion', [0])],
      chunks: [chunk('akdae.de')],
      entries: [entry('akdae.de')],
      numbering: new Map(),
    });

    expect(body).toBe(
      '**Schleifendiuretika (bei erhaltener Nierenfunktion):** [turn0search0] Furosemid i.v.',
    );
  });

  test('keeps italic text intact when the passage ends inside it', () => {
    const text = '*Ziel: Kalium aus dem Körper entfernen.*\n\nEKG überwachen.';

    const body = anchorClaims({
      text,
      supports: [supportFor(text, 'Ziel: Kalium aus dem Körper entfernen', [0])],
      chunks: [chunk('akdae.de')],
      entries: [entry('akdae.de')],
      numbering: new Map(),
    });

    expect(body).toBe('*Ziel: Kalium aus dem Körper entfernen.* [turn0search0]\n\nEKG überwachen.');
  });

  test('leaves the opening marker of the next bold text alone', () => {
    const text = 'Kalium senken. **Wichtig:** EKG überwachen.';

    const body = anchorClaims({
      text,
      supports: [supportFor(text, 'Kalium senken', [0])],
      chunks: [chunk('akdae.de')],
      entries: [entry('akdae.de')],
      numbering: new Map(),
    });

    expect(body).toBe('Kalium senken. [turn0search0] **Wichtig:** EKG überwachen.');
  });

  test('gives every attributed sentence its own anchor', () => {
    const text = 'Feste Nahrung bis 6 h vorher. Klare Flüssigkeit bis 2 h vorher.';

    const body = anchorClaims({
      text,
      supports: [
        supportFor(text, 'Feste Nahrung bis 6 h vorher.', [0]),
        supportFor(text, 'Klare Flüssigkeit bis 2 h vorher.', [1]),
      ],
      chunks: [chunk('awmf.org'), chunk('dgn.org')],
      entries: [entry('awmf.org'), entry('dgn.org')],
      numbering: new Map(),
    });

    expect(body).toBe(
      'Feste Nahrung bis 6 h vorher. [turn0search0] Klare Flüssigkeit bis 2 h vorher. [turn0search1]',
    );
  });

  test('anchors the occurrence Google pointed at when a sentence repeats after umlauts', () => {
    const text = 'Für Ältere: Dosis 2,5 mg. Für Jüngere gilt: Dosis 2,5 mg.';

    const body = anchorClaims({
      text,
      supports: [supportFor(text, 'Dosis 2,5 mg.', [0], text.indexOf('Jüngere'))],
      chunks: [chunk('awmf.org')],
      entries: [entry('awmf.org')],
      numbering: new Map(),
    });

    expect(body).toBe('Für Ältere: Dosis 2,5 mg. Für Jüngere gilt: Dosis 2,5 mg. [turn0search0]');
  });

  test('merges nested passages that cite the same source into one anchor', () => {
    const text = 'Bis 4,5 h ist die Lyse zugelassen, danach nur nach Bildgebung.';

    const body = anchorClaims({
      text,
      supports: [
        supportFor(text, 'Bis 4,5 h ist die Lyse zugelassen', [0]),
        supportFor(text, text, [0]),
      ],
      chunks: [chunk('awmf.org')],
      entries: [entry('awmf.org')],
      numbering: new Map(),
    });

    expect(body).toBe(`${text} [turn0search0]`);
  });

  test('lists several sources behind one passage in one anchor', () => {
    const text = 'Apixaban wird auf 2,5 mg reduziert.';

    const body = anchorClaims({
      text,
      supports: [supportFor(text, text, [1, 0])],
      chunks: [chunk('awmf.org'), chunk('dgn.org')],
      entries: [entry('awmf.org'), entry('dgn.org')],
      numbering: new Map(),
    });

    expect(body).toBe(`${text} [turn0search0, turn0search1]`);
  });

  test('numbers an anchor by the source list, not by the search result order', () => {
    const text = 'Laut DGN gilt X.';

    const body = anchorClaims({
      text,
      supports: [supportFor(text, text, [0])],
      chunks: [chunk('dgn.org'), chunk('awmf.org')],
      entries: [entry('awmf.org'), entry('dgn.org')],
      numbering: new Map(),
    });

    expect(body).toBe(`${text} [turn0search1]`);
  });

  test('gives no anchor to a search result that is not among the kept sources', () => {
    const text = 'Kassenleistung Y.';

    const body = anchorClaims({
      text,
      supports: [supportFor(text, text, [1])],
      chunks: [chunk('awmf.org'), chunk('aok.de')],
      entries: [entry('awmf.org')],
      numbering: new Map(),
    });

    expect(body).toBe(text);
  });

  test("removes the model's citation markers but keeps bracketed numbers that are not sources", () => {
    const body = anchorClaims({
      text: 'Studie [2023] zeigt Z [1].',
      supports: [],
      chunks: [],
      entries: [],
      numbering: new Map([[1, null]]),
    });

    expect(body).toBe('Studie [2023] zeigt Z.');
  });
});

describe('formatAnswer', () => {
  test('does not warn when a search backed the answer', () => {
    expect(formatAnswer({ body: 'A', grounded: true })).toBe('A');
  });

  test('leaves the source list to the Sources panel', () => {
    expect(formatAnswer({ body: 'A [turn0search0]', grounded: true })).not.toMatch(
      /Quellen:|Hinweis:|\]\(/,
    );
  });

  test('answers with a warning rather than refusing when no search backed the answer', () => {
    const out = formatAnswer({ body: 'Aus dem Gedächtnis.', grounded: false });

    expect(out).toContain('Aus dem Gedächtnis.');
    expect(out).toMatch(/^WARNUNG/);
  });
});

describe('scrubIdentifiers', () => {
  test('drops DOI, PMID and register numbers but keeps the anchor', () => {
    const body =
      'Apixaban 5 mg zweimal täglich (doi:10.1056/NEJMoa1107039; PMID 21870978). [turn0search0]';

    expect(scrubIdentifiers(body)).toBe('Apixaban 5 mg zweimal täglich. [turn0search0]');
  });

  test('drops an AWMF register number inside a longer bracket', () => {
    expect(scrubIdentifiers('laut AWMF-Leitlinie (S3, AWMF-Registernummer 020-020) gilt')).toBe(
      'laut AWMF-Leitlinie (S3) gilt',
    );
  });

  test('turns links into their text and removes bare URLs', () => {
    expect(scrubIdentifiers('Siehe [RKI](https://www.rki.de/x) und https://stiko.de/y.')).toBe(
      'Siehe RKI und.',
    );
  });

  test('keeps years that are part of the content', () => {
    expect(scrubIdentifiers('Seit 2021 gilt die Empfehlung.')).toBe(
      'Seit 2021 gilt die Empfehlung.',
    );
  });
});

describe('answerNotices', () => {
  const now = new Date('2026-12-04T12:00:00Z');
  const entry = (over) => ({ domain: 'awmf.org', jahr: '2025', land: 'DE', ...over });
  const notices = (body, entries, query = 'Frage') => answerNotices({ body, entries, query, now });

  test('adds nothing for a current German source', () => {
    expect(notices('A [turn0search0]', [entry()])).toEqual({ lead: [], end: [] });
  });

  test('flags a source four or more years old', () => {
    expect(notices('A [turn0search0]', [entry({ jahr: '2022' })]).lead).toEqual([
      'Die gefundenen Angaben geben möglicherweise nicht den aktuellen Stand wieder.',
    ]);
  });

  test('flags a recommendation the text calls expired or under revision', () => {
    expect(notices('Die Leitlinie ist abgelaufen. [turn0search0]', [entry()]).lead).toHaveLength(1);
  });

  test('ignores an old source the answer is not anchored to', () => {
    const entries = [entry(), entry({ jahr: '2015', land: 'US' })];

    expect(notices('A [turn0search0]', entries).lead).toEqual([]);
  });

  test('names foreign countries from the source block or the domain', () => {
    const entries = [entry({ land: 'CH' }), entry({ domain: 'nih.gov', land: null })];

    expect(notices('A [turn0search0, turn0search1]', entries).lead).toEqual([
      'Ein Teil der Angaben stammt aus Quellen aus dem Ausland (Schweiz, Vereinigte Staaten); ' +
        'Zulassung und Empfehlungen können in Deutschland abweichen.',
    ]);
  });

  test('treats .com and .org without a country field as unknown', () => {
    expect(
      notices('A [turn0search0]', [entry({ domain: 'example.org', land: null })]).lead,
    ).toEqual([]);
  });

  test('closes vaccination answers with the STIKO bulletin', () => {
    expect(notices('A [turn0search0]', [entry()], 'Pneumokokken Impfung Erwachsene').end).toEqual([
      'Maßgeblich ist das jeweils aktuelle Epidemiologische Bulletin der STIKO.',
    ]);
  });
});

describe('withNotices', () => {
  test('puts lead notices after the first paragraph and closing ones at the end', () => {
    const body = '## Dosierung\n\nErster Absatz.\n\nZweiter Absatz.';

    expect(withNotices(body, { lead: ['Hinweis.'], end: ['Schluss.'] })).toBe(
      '## Dosierung\n\nErster Absatz.\n\nHinweis.\n\nZweiter Absatz.\n\nSchluss.',
    );
  });

  test('leaves the text alone without notices', () => {
    expect(withNotices('A\n\nB', { lead: [], end: [] })).toBe('A\n\nB');
  });
});

describe('buildGroundingPrompt', () => {
  test('carries the clinical question through unchanged', () => {
    const query = 'Welches Zeitfenster gilt für die Thrombolyse?';

    expect(buildGroundingPrompt(query)).toContain(query);
  });

  test('points the search at the AWMF register and its societies first', () => {
    const query = 'Welches Zeitfenster gilt für die Thrombolyse?';

    expect(buildGroundingPrompt(query)).toMatch(
      /AWMF-Leitlinienregister \(register\.awmf\.org\)[\s\S]*AWMF-Fachgesellschaften/,
    );
  });

  test('keeps the search from claiming that no guideline exists', () => {
    const query = 'Wie behandle ich eine Hyperkaliämie mit EKG-Veränderungen?';

    expect(buildGroundingPrompt(query)).toMatch(
      /keine passende Leitlinie, schreibe nicht, dass es keine gibt[\s\S]*gefundenen Quellen/,
    );
  });

  test('stays medical unless the question is marked non-medical', () => {
    const query = 'Welches Zeitfenster gilt für die Thrombolyse?';

    expect(buildGroundingPrompt(query, { medical: true })).toBe(buildGroundingPrompt(query));
    expect(buildGroundingPrompt(query, {})).toBe(buildGroundingPrompt(query));
  });

  test('searches a non-medical question without the medical guideline focus', () => {
    const query = 'Wann ist das nächste Spiel des FC Liverpool?';
    const prompt = buildGroundingPrompt(query, { medical: false });

    expect(prompt).toContain(`Frage: ${query}`);
    expect(prompt).not.toMatch(/medizin|AWMF|Leitlinie|Evidenz/i);
  });

  test('tells the search how the answer must read', () => {
    const prompt = buildGroundingPrompt('Wie wird Apixaban dosiert?');

    expect(prompt).toMatch(/höchstens etwa 300 Wörter/);
    expect(prompt).toMatch(/keine Dokumenttitel, Leitlinienklassen/);
    expect(prompt).toMatch(/Apotheken, Praxen, Shops[\s\S]*Fachinformation entnehmen/);
    expect(prompt).toMatch(/Die Websuche hat zu \[Aspekt\] keine Angabe geliefert/);
    expect(prompt).toMatch(/Keine Einleitung wie „laut den einschlägigen Leitlinien“/);
    expect(prompt).toMatch(/nur für eine Gruppe \(etwa Kinder\), nenne sie/);
  });

  test('never asks the search to name a body as the source of a passage', () => {
    const prompt = buildGroundingPrompt('Wie wird Apixaban dosiert?');

    expect(prompt).not.toMatch(/„laut AWMF-Leitlinie“/);
    expect(prompt).not.toMatch(/nennst du/);
  });

  test('asks a non-medical search for the same source block as a medical one', () => {
    const sourceBlock = (prompt) => prompt.slice(prompt.indexOf('Beende die Antwort'));
    const query = 'Wann ist das nächste Spiel des FC Liverpool?';

    expect(sourceBlock(buildGroundingPrompt(query, { medical: false }))).toBe(
      sourceBlock(buildGroundingPrompt(query)),
    );
  });
});
