const fs = require('fs');
const os = require('os');
const path = require('path');

const mockClients = [];
jest.mock('@google-cloud/vertexai', () => ({
  VertexAI: jest.fn().mockImplementation((options) => {
    const client = {
      options,
      models: [],
      preview: {
        getGenerativeModel: (params) => {
          client.models.push(params);
          return {};
        },
      },
    };
    mockClients.push(client);
    return client;
  }),
}));

jest.mock('~/models', () => ({ spendTokens: jest.fn() }));

const { spendTokens } = require('~/models');
const WebGroundingEnterprise = require('../WebGroundingEnterprise');

/** Stands in for the Vertex generative model, answering each call with the next canned response. */
const stubModel = (responses) => {
  const queue = [...responses];
  const asked = [];
  return {
    asked,
    generateContent: async ({ contents }) => {
      asked.push(contents[0].parts[0].text);
      const next = queue.shift();
      if (next instanceof Error) {
        throw next;
      }
      return { response: next };
    },
  };
};

const usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 };

const groundedResponse = (text, domains, attributed = domains.map((_, i) => [i])) => ({
  candidates: [
    {
      content: { role: 'model', parts: [{ text }] },
      finishReason: 'STOP',
      groundingMetadata: {
        webSearchQueries: ['Thrombolyse Zeitfenster Leitlinie'],
        searchEntryPoint: { renderedContent: '<div></div>' },
        groundingChunks: domains.map((d) => ({
          web: {
            uri: `https://vertexaisearch.cloud.google.com/grounding-api-redirect/${d}`,
            title: d,
            domain: d,
          },
        })),
        groundingSupports: attributed.map((indices, k) => ({
          segment: { endIndex: 10 * (k + 1), text: 'Aussage' },
          groundingChunkIndices: indices,
        })),
      },
    },
  ],
  usageMetadata,
});

/** What Vertex returns when the model searched but nothing could be attributed: queries, no chunks. */
const emptyResponse = (text) => ({
  candidates: [
    {
      content: { role: 'model', parts: [{ text }] },
      finishReason: 'STOP',
      groundingMetadata: {
        webSearchQueries: ['Thrombolyse Zeitfenster Leitlinie AWMF DGN'],
        searchEntryPoint: { renderedContent: '<div></div>' },
      },
    },
  ],
  usageMetadata,
});

const QUERY = 'Welches Zeitfenster gilt für die Thrombolyse bei Frau M., 67 Jahre?';

const toolWith = (search, policy = {}) => {
  const tool = new WebGroundingEnterprise({ override: true });
  tool.policy = { excludeDomains: [], ...policy };
  tool.generativeModel = search;
  return tool;
};

/** Invokes the tool the way LibreChat's tool executor does, so the result is a ToolMessage. */
const invokeTool = (tool, turn = 0, args = { query: QUERY }) =>
  tool.invoke(args, {
    toolCall: { id: 'call_1', name: 'web_grounding_enterprise', args, turn },
  });

describe('WebGroundingEnterprise', () => {
  test('stops searching after three searches in one answer', async () => {
    const search = stubModel([]);

    const { content, artifact } = await invokeTool(toolWith(search), 3);

    expect(search.asked).toHaveLength(0);
    expect(content).toMatch(/^Suchlimit erreicht/);
    expect(artifact).toBeUndefined();
  });

  test('searches once when the search returns results', async () => {
    const search = stubModel([
      groundedResponse('Bis 4,5 h [1].\n[[QUELLEN]]\n1|awmf.org|2023|S2e', ['awmf.org']),
    ]);

    await invokeTool(toolWith(search));

    expect(search.asked).toHaveLength(1);
  });

  test('hands the sources to the Sources panel by domain, in the order the answer cites them', async () => {
    const search = stubModel([
      groundedResponse(
        'Bis 4,5 h [1], laut Leitlinie [2].\n[[QUELLEN]]\n1|dgn.org|2023|DGN\n2|awmf.org|2023|S2e',
        ['dgn.org', 'awmf.org'],
      ),
    ]);

    const { artifact } = await invokeTool(toolWith(search), 2);

    expect(artifact).toEqual({
      web_search: {
        turn: 2,
        organic: [
          {
            position: 1,
            link: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/dgn.org',
            title: 'dgn.org',
            attribution: 'dgn.org',
          },
          {
            position: 2,
            link: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/awmf.org',
            title: 'awmf.org',
            attribution: 'awmf.org',
          },
        ],
      },
    });
  });

  test('marks each claim in the text the agent reads with an anchor to its source', async () => {
    const claim = 'Bis 4,5 h nach Symptombeginn';
    const response = groundedResponse(`${claim} [1].\n[[QUELLEN]]\n1|awmf.org|2023|S2e`, [
      'awmf.org',
    ]);
    response.candidates[0].groundingMetadata.groundingSupports = [
      { segment: { endIndex: Buffer.byteLength(claim), text: claim }, groundingChunkIndices: [0] },
    ];

    const { content } = await invokeTool(toolWith(stubModel([response])), 1);

    expect(content).toContain(`${claim}. [turn1search0]`);
  });

  test('keeps a cited source the search never returned out of the Sources panel', async () => {
    const search = stubModel([
      groundedResponse(
        'A gilt [1]. B gilt [2].\n[[QUELLEN]]\n1|awmf.org|2023|S3\n2|erfunden.de|2024|x',
        ['awmf.org'],
      ),
    ]);

    const { artifact } = await invokeTool(toolWith(search));

    expect(artifact?.web_search?.organic?.map((source) => source.title)).toEqual(['awmf.org']);
  });

  test('points the search at the AWMF register', async () => {
    const search = stubModel([
      groundedResponse('Bis 4,5 h [1].\n[[QUELLEN]]\n1|awmf.org|2023|S2e', [
        'awmf.org',
        'blog.example',
      ]),
    ]);

    await invokeTool(toolWith(search));

    expect(search.asked).toHaveLength(1);
    expect(search.asked[0]).toContain('AWMF-Leitlinienregister');
  });

  test('searches a question marked non-medical without the medical guideline focus', async () => {
    const query = 'Wann ist das nächste Spiel des FC Liverpool?';
    const search = stubModel([
      groundedResponse('Am 22. November [1].\n[[QUELLEN]]\n1|liverpoolfc.com|2026|Spielplan', [
        'liverpoolfc.com',
      ]),
    ]);

    const { content, artifact } = await invokeTool(toolWith(search), 0, { query, medical: false });

    expect(search.asked).toHaveLength(1);
    expect(search.asked[0]).toContain(query);
    expect(search.asked[0]).not.toMatch(/medizin|AWMF|Leitlinie|Evidenz/i);
    expect(content).not.toContain('Quellen:');
    expect(artifact?.web_search?.organic?.map((source) => source.title)).toEqual([
      'liverpoolfc.com',
    ]);
  });

  test('keeps the medical guideline focus for a question marked medical', async () => {
    const search = stubModel([
      groundedResponse('Bis 4,5 h [1].\n[[QUELLEN]]\n1|awmf.org|2023|S2e', ['awmf.org']),
    ]);

    await invokeTool(toolWith(search), 0, { query: QUERY, medical: true });

    expect(search.asked[0]).toContain('AWMF-Leitlinienregister');
  });

  test('keeps a result from other sources instead of searching again', async () => {
    const search = stubModel([
      groundedResponse('Ein Blog nennt 6 h [1].\n[[QUELLEN]]\n1|blog.example|-|Blog', [
        'blog.example',
      ]),
      groundedResponse('Bis 4,5 h [1].\n[[QUELLEN]]\n1|nih.gov|2024|Review', ['nih.gov']),
    ]);

    const { content, artifact } = await invokeTool(toolWith(search));

    expect(search.asked).toHaveLength(1);
    expect(content).toContain('Ein Blog nennt 6 h.');
    expect(content).not.toMatch(/WARNUNG/);
    expect(artifact.web_search.organic.map((source) => source.title)).toEqual(['blog.example']);
  });

  test('searches once more with the same prompt when the first search comes back empty', async () => {
    const search = stubModel([
      emptyResponse('Aus dem Gedächtnis [1].\n[[QUELLEN]]\n1|dgn.org|2022|Leitlinie'),
      groundedResponse('Bis 4,5 h [1].\n[[QUELLEN]]\n1|awmf.org|2023|S2e', ['awmf.org']),
    ]);

    const { content: out } = await invokeTool(toolWith(search));

    expect(search.asked).toHaveLength(2);
    expect(search.asked[0]).toContain('AWMF-Leitlinienregister');
    expect(search.asked[1]).toBe(search.asked[0]);
    expect(out).toContain('Bis 4,5 h.');
    expect(out).not.toMatch(/WARNUNG/);
  });

  test('gives up after the second attempt and says the answer is unbacked', async () => {
    const search = stubModel([
      emptyResponse('Erster Versuch.'),
      emptyResponse('Zweiter Versuch [1].\n[[QUELLEN]]\n1|dgn.org|2022|Leitlinie'),
      groundedResponse('Dritter Versuch.', ['awmf.org']),
    ]);

    const { content: out } = await invokeTool(toolWith(search));

    expect(search.asked).toHaveLength(2);
    expect(out).toMatch(/nicht durch eine Websuche belegt/);
    expect(out).toContain('Zweiter Versuch.');
    expect(out).not.toContain('dgn.org');
  });

  test('drops a cited source the search never returned and numbers the rest', async () => {
    const search = stubModel([
      groundedResponse(
        'A gilt [1]. B gilt [2]. C gilt [3].\n[[QUELLEN]]\n1|awmf.org|2023|S3\n2|erfunden.de|2024|x\n3|dgn.org|2023|DGN',
        ['awmf.org', 'dgn.org'],
      ),
    ]);

    const { content: out, artifact } = await invokeTool(toolWith(search));

    expect(out).toContain('A gilt. B gilt. C gilt.');
    expect(artifact.web_search.organic.map((source) => source.title)).toEqual([
      'awmf.org',
      'dgn.org',
    ]);
    expect(out).not.toContain('erfunden.de');
    expect(out).not.toMatch(/Quellen:|Hinweis:/);
  });

  test('lists weak sources rather than refusing', async () => {
    const search = stubModel([
      groundedResponse('Belastbare Evidenz fehlt [1].\n[[QUELLEN]]\n1|netdoktor.de|2022|Portal', [
        'netdoktor.de',
      ]),
    ]);

    const { content: out, artifact } = await invokeTool(toolWith(search));

    expect(out).toContain('Belastbare Evidenz fehlt.');
    expect(artifact.web_search.organic.map((source) => source.title)).toEqual(['netdoktor.de']);
    expect(out).not.toMatch(/verifiziert/);
  });

  test('keeps only the unnamed search results the answer is attributed to', async () => {
    const search = stubModel([
      groundedResponse(
        'Bis 4,5 h.\n[[QUELLEN]]\n1|awmf.org|2023|S2e',
        ['awmf.org', 'dgn.org', 'aok.de'],
        [[0], [1]],
      ),
    ]);

    const { artifact } = await invokeTool(toolWith(search));

    expect(artifact.web_search.organic.map((source) => source.title)).toEqual([
      'awmf.org',
      'dgn.org',
    ]);
  });

  test('reports a failed search as a message instead of throwing', async () => {
    const search = stubModel([new Error('socket hang up')]);

    const { content: out } = await invokeTool(toolWith(search));

    expect(out).toMatch(/Websuche ist fehlgeschlagen/);
    expect(out).toMatch(/keine Aussage als durch eine Suche belegt/);
  });
});

describe('WebGroundingEnterprise token usage', () => {
  const sources = 'Bis 4,5 h [1].\n[[QUELLEN]]\n1|awmf.org|2023|S2e';
  const usage = {
    promptTokenCount: 120,
    toolUsePromptTokenCount: 30,
    candidatesTokenCount: 40,
    thoughtsTokenCount: 8,
  };
  const withUsage = (response) => ({ ...response, usageMetadata: usage });

  const userTool = (search) => {
    const tool = toolWith(search);
    tool.userId = 'user-1';
    tool.geminiModel = 'gemini-3.8-flash';
    return tool;
  };

  const invokeInConversation = (tool) =>
    tool.invoke(
      { query: QUERY },
      {
        toolCall: { id: 'call_1', name: 'web_grounding_enterprise', args: { query: QUERY } },
        configurable: { thread_id: 'convo-1', run_id: 'msg-1' },
      },
    );

  beforeEach(() => spendTokens.mockReset());

  test('records the search call under its own context, tool and thinking tokens included', async () => {
    const search = stubModel([withUsage(groundedResponse(sources, ['awmf.org']))]);

    await invokeInConversation(userTool(search));

    expect(spendTokens).toHaveBeenCalledTimes(1);
    expect(spendTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        user: 'user-1',
        model: 'gemini-3.8-flash',
        conversationId: 'convo-1',
        messageId: 'msg-1',
        context: 'web_grounding',
      }),
      { promptTokens: 150, completionTokens: 48 },
    );
  });

  test('records both calls when an empty search is retried', async () => {
    const search = stubModel([
      withUsage(emptyResponse('Keine Treffer.')),
      withUsage(groundedResponse(sources, ['awmf.org'])),
    ]);

    await invokeInConversation(userTool(search));

    expect(spendTokens).toHaveBeenCalledTimes(2);
  });

  test('records nothing without a user to charge', async () => {
    const search = stubModel([withUsage(groundedResponse(sources, ['awmf.org']))]);

    await invokeTool(toolWith(search));

    expect(spendTokens).not.toHaveBeenCalled();
  });

  test('answers even when the usage cannot be recorded', async () => {
    spendTokens.mockRejectedValue(new Error('mongo down'));
    const search = stubModel([withUsage(groundedResponse(sources, ['awmf.org']))]);

    const { content: out } = await invokeInConversation(userTool(search));

    expect(out).not.toMatch(/WARNUNG|fehlgeschlagen/);
  });
});

describe('WebGroundingEnterprise overload retries', () => {
  /** What the Vertex SDK throws for a 4xx: the status sits on the cause. */
  const clientError = (status, text) =>
    Object.assign(new Error(`[VertexAI.ClientError]: got status: ${status} ${text}. {}`), {
      name: 'ClientError',
      cause: { code: status },
    });
  const overloaded = () => clientError(429, 'Too Many Requests');
  const answer = () =>
    groundedResponse('Bis 4,5 h [1].\n[[QUELLEN]]\n1|awmf.org|2023|S2e', ['awmf.org']);

  /** Lets fake time run past every backoff wait while the tool works. */
  const settle = async (tool) => {
    const pending = invokeTool(tool);
    await jest.advanceTimersByTimeAsync(60000);
    return pending;
  };

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('answers from a retry after an overloaded search', async () => {
    const search = stubModel([overloaded(), answer()]);

    const { content } = await settle(toolWith(search));

    expect(search.asked).toHaveLength(2);
    expect(content).toContain('Bis 4,5 h.');
  });

  test('tells the agent the search is unavailable after three overloaded tries', async () => {
    const search = stubModel([overloaded(), overloaded(), overloaded(), answer()]);

    const { content, artifact } = await settle(toolWith(search));

    expect(search.asked).toHaveLength(3);
    expect(content).toMatch(/Websuche ist gerade nicht verfügbar/);
    expect(content).toMatch(/keine Aussage als durch eine Suche belegt/);
    expect(artifact).toBeUndefined();
  });

  test('does not retry a rejected search', async () => {
    const search = stubModel([clientError(400, 'Bad Request'), answer()]);

    const { content } = await settle(toolWith(search));

    expect(search.asked).toHaveLength(1);
    expect(content).toMatch(/Websuche ist fehlgeschlagen/);
  });

  /** A tool whose overloaded search can move to a second model. */
  const withFallback = (search, fallback) => {
    const tool = toolWith(search);
    tool.geminiModel = 'gemini-3.8-flash';
    tool.fallbackModel = 'gemini-4-argon';
    tool.fallbackGenerativeModel = fallback;
    return tool;
  };

  test('searches with the fallback model once the main one stays overloaded', async () => {
    const search = stubModel([overloaded(), overloaded(), answer()]);
    const fallback = stubModel([answer()]);

    const { content } = await settle(withFallback(search, fallback));

    expect(search.asked).toHaveLength(2);
    expect(fallback.asked).toHaveLength(1);
    expect(content).toContain('Bis 4,5 h.');
  });

  test('stays on the main model when its retry answers', async () => {
    const search = stubModel([overloaded(), answer()]);
    const fallback = stubModel([answer()]);

    await settle(withFallback(search, fallback));

    expect(search.asked).toHaveLength(2);
    expect(fallback.asked).toHaveLength(0);
  });

  test('does not fall back for a rejected search', async () => {
    const search = stubModel([clientError(400, 'Bad Request')]);
    const fallback = stubModel([answer()]);

    const { content } = await settle(withFallback(search, fallback));

    expect(fallback.asked).toHaveLength(0);
    expect(content).toMatch(/Websuche ist fehlgeschlagen/);
  });

  test('tells the agent the search is unavailable when both models are overloaded', async () => {
    const search = stubModel([overloaded(), overloaded()]);
    const fallback = stubModel([overloaded(), overloaded(), overloaded()]);

    const { content } = await settle(withFallback(search, fallback));

    expect(fallback.asked).toHaveLength(3);
    expect(content).toMatch(/Websuche ist gerade nicht verfügbar/);
  });

  test('records a fallback search under the model that answered', async () => {
    spendTokens.mockReset();
    const search = stubModel([overloaded(), overloaded()]);
    const fallback = stubModel([answer()]);
    const tool = withFallback(search, fallback);
    tool.userId = 'user-1';

    await settle(tool);

    expect(spendTokens).toHaveBeenCalledTimes(1);
    expect(spendTokens.mock.calls[0][0].model).toBe('gemini-4-argon');
  });

  test('stops retrying once the search has used its budget', async () => {
    const search = stubModel([emptyResponse('Erster Versuch.'), overloaded(), answer()]);
    const { generateContent } = search;
    search.generateContent = async (request) => {
      if (search.asked.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 19000));
      }
      return generateContent(request);
    };

    const { content } = await settle(toolWith(search));

    expect(search.asked).toHaveLength(2);
    expect(content).toMatch(/Websuche ist gerade nicht verfügbar/);
  });
});

describe('WebGroundingEnterprise client wiring', () => {
  const saved = { ...process.env };
  let dir;

  beforeEach(() => {
    mockClients.length = 0;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wge-'));
    const key = path.join(dir, 'key.json');
    const policy = path.join(dir, 'policy.json');
    fs.writeFileSync(
      key,
      JSON.stringify({
        project_id: 'example-pub-dev-genai-portal',
        client_email: 'sa@x',
        private_key: 'k',
      }),
    );
    fs.writeFileSync(policy, JSON.stringify({ excludeDomains: ['junk.example'] }));
    process.env.GOOGLE_LOC = 'eu';
    process.env.GOOGLE_SERVICE_KEY_FILE = key;
    process.env.WEB_GROUNDING_SOURCES_FILE = policy;
    delete process.env.WEB_GROUNDING_MODEL;
    delete process.env.WEB_GROUNDING_FALLBACK_MODEL;
    delete process.env.WEB_GROUNDING_THINKING_LEVEL;
  });

  afterEach(() => {
    process.env = { ...saved };
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('runs the search on the agent model through one client on the PSC endpoint', () => {
    new WebGroundingEnterprise({ geminiModel: 'gemini-3.8-flash' });

    expect(mockClients).toHaveLength(1);
    expect(mockClients[0].options.apiEndpoint).toBe('aiplatform.eu.rep.googleapis.com');
    expect(mockClients[0].models).toEqual([
      {
        model: 'gemini-3.8-flash',
        tools: [{ enterpriseWebSearch: { excludeDomains: ['junk.example'] } }],
      },
    ]);
  });

  test('lets an explicit model override replace the agent model', () => {
    process.env.WEB_GROUNDING_MODEL = 'gemini-3.5-flash-lite';

    new WebGroundingEnterprise({ geminiModel: 'gemini-3.8-flash' });

    expect(mockClients[0].models.map((m) => m.model)).toEqual(['gemini-3.5-flash-lite']);
  });

  test('builds the fallback search model next to the main one', () => {
    process.env.WEB_GROUNDING_MODEL = 'gemini-3.8-flash';
    process.env.WEB_GROUNDING_FALLBACK_MODEL = 'gemini-4-argon';

    new WebGroundingEnterprise({ geminiModel: 'gemini-3.8-flash' });

    expect(mockClients[0].models.map((m) => m.model)).toEqual([
      'gemini-3.8-flash',
      'gemini-4-argon',
    ]);
  });

  test('builds no fallback that names the main model', () => {
    process.env.WEB_GROUNDING_MODEL = 'gemini-4-argon';
    process.env.WEB_GROUNDING_FALLBACK_MODEL = 'gemini-4-argon';

    new WebGroundingEnterprise({ geminiModel: 'gemini-3.8-flash' });

    expect(mockClients[0].models.map((m) => m.model)).toEqual(['gemini-4-argon']);
  });

  test('sets the thinking level of the search model when one is configured', () => {
    process.env.WEB_GROUNDING_MODEL = 'gemini-3.5-flash';
    process.env.WEB_GROUNDING_THINKING_LEVEL = 'LOW';

    new WebGroundingEnterprise({ geminiModel: 'gemini-3.8-flash' });

    expect(mockClients[0].models).toEqual([
      {
        model: 'gemini-3.5-flash',
        tools: [{ enterpriseWebSearch: { excludeDomains: ['junk.example'] } }],
        generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } },
      },
    ]);
  });
});
