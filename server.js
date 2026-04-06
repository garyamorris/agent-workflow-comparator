import http from 'node:http';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const PORT = Number(process.env.PORT || 3000);
const DEFAULT_SCENARIO = `You are comparing how three different LLM systems handle a small multi-agent workflow.

Task:
Design a launch checklist for a tiny developer tool that must be safe to demo publicly. Include one coordinator, one researcher, and one critic. The result should show how the agents hand work off to each other and how much context each agent needs. Keep the answer neutral and practical.`;

const PROVIDERS = [
  { id: 'openai', label: 'OpenAI', model: process.env.OPENAI_MODEL || 'gpt-4.1-mini', key: process.env.OPENAI_API_KEY },
  { id: 'gemini', label: 'Gemini', model: process.env.GEMINI_MODEL || 'gemini-2.5-flash', key: process.env.GEMINI_API_KEY },
  { id: 'claude', label: 'Claude', model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6', key: process.env.ANTHROPIC_API_KEY }
];

const INDEX_HTML = readFileSync(new URL('./index.html', import.meta.url), 'utf8')
  .replaceAll('__DEFAULT_SCENARIO__', JSON.stringify(DEFAULT_SCENARIO));

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'GET' && url.pathname === '/') {
      sendHtml(res, INDEX_HTML);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/bootstrap') {
      sendJson(res, 200, {
        keyHint: buildKeyHint(),
        defaultMode: pickDefaultMode()
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/compare') {
      const body = await readJsonBody(req);
      const response = await compareProviders(body || {});
      sendJson(res, 200, response);
      return;
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    sendJson(res, 500, { error: error instanceof Error ? error.message : 'Internal server error' });
  }
});

server.listen(PORT, () => {
  console.log(`Agent Workflow Comparator listening on http://localhost:${PORT}`);
});

function hasLiveKeys() {
  return PROVIDERS.some((provider) => provider.key);
}

function pickDefaultMode() {
  return hasLiveKeys() ? 'auto' : 'demo';
}

function buildKeyHint() {
  const providerStatus = PROVIDERS.map((provider) => `${provider.label}: ${provider.key ? 'connected' : 'missing key'}`).join(' · ');
  const modeHint = hasLiveKeys()
    ? 'Live mode is available. The app will call provider APIs directly and capture latency plus token usage where available.'
    : 'Demo mode will run until API keys are provided. Set OPENAI_API_KEY, GEMINI_API_KEY, and ANTHROPIC_API_KEY for live comparisons.';
  return `${providerStatus}. ${modeHint}`;
}

function resolveMode(requestedMode) {
  if (requestedMode === 'demo') return 'demo';
  if (requestedMode === 'live') return 'live';
  return hasLiveKeys() ? 'live' : 'demo';
}

async function compareProviders(body) {
  const scenario = String(body.scenario || '').trim() || DEFAULT_SCENARIO;
  const mode = resolveMode(String(body.mode || 'auto'));
  const temperature = clampNumber(body.temperature, 0, 1.5, 0.2);
  const maxOutputTokens = clampNumber(body.maxOutputTokens, 128, 4096, 1400, true);

  if (mode === 'live' && !hasLiveKeys()) {
    throw new Error('Live mode requested, but no API keys are configured.');
  }

  const results = await Promise.all(PROVIDERS.map((provider) => runProvider(provider, { scenario, mode, temperature, maxOutputTokens })));
  return {
    mode,
    scenario,
    summary: buildSummary(results, mode),
    results,
    notes: {
      modeNote: mode === 'demo'
        ? 'This run is synthetic. It preserves the same output structure across providers, but the values are generated locally.'
        : 'This run queried the live provider APIs and measured the observed response time end-to-end.'
    }
  };
}

async function runProvider(provider, { scenario, mode, temperature, maxOutputTokens }) {
  const startedAt = performance.now();
  if (mode === 'demo' || !provider.key) {
    const demo = buildDemoResult(provider, scenario);
    return {
      providerId: provider.id,
      providerLabel: provider.label,
      model: provider.model,
      mode: 'demo',
      status: provider.key ? 'demo' : 'mock',
      latencyMs: Math.round(performance.now() - startedAt),
      usage: demo.usage,
      transcript: demo.transcript,
      finalAnswer: demo.finalAnswer,
      parsed: true,
      rawText: JSON.stringify(demo, null, 2),
      communication: demo.communication
    };
  }

  try {
    const apiResult = await callProvider(provider, scenario, { temperature, maxOutputTokens });
    return {
      providerId: provider.id,
      providerLabel: provider.label,
      model: provider.model,
      mode: 'live',
      status: 'ok',
      latencyMs: Math.round(performance.now() - startedAt),
      usage: apiResult.usage,
      transcript: apiResult.transcript,
      finalAnswer: apiResult.finalAnswer,
      parsed: apiResult.parsed,
      rawText: apiResult.rawText,
      communication: apiResult.communication
    };
  } catch (error) {
    const demo = buildDemoResult(provider, scenario);
    return {
      providerId: provider.id,
      providerLabel: provider.label,
      model: provider.model,
      mode: 'fallback-demo',
      status: error instanceof Error ? error.message : 'provider error',
      latencyMs: Math.round(performance.now() - startedAt),
      usage: demo.usage,
      transcript: demo.transcript,
      finalAnswer: demo.finalAnswer,
      parsed: false,
      rawText: String(error instanceof Error ? error.message : error),
      communication: demo.communication
    };
  }
}

async function callProvider(provider, scenario, { temperature, maxOutputTokens }) {
  const prompt = buildWorkflowPrompt(provider.label, provider.model, scenario);
  if (provider.id === 'openai') return callOpenAI(provider, prompt, { temperature, maxOutputTokens });
  if (provider.id === 'gemini') return callGemini(provider, prompt, { temperature, maxOutputTokens });
  return callAnthropic(provider, prompt, { temperature, maxOutputTokens });
}

function buildWorkflowPrompt(providerLabel, model, scenario) {
  return [
    'You are simulating a neutral, three-agent workflow using the same task across providers.',
    `Provider label: ${providerLabel}. Model: ${model}.`,
    'Do not mention hidden chain-of-thought. Focus only on the communication transcript that would be visible to an observer.',
    'Output ONLY valid JSON with this structure:',
    '{',
    '  "provider": string,',
    '  "model": string,',
    '  "transcript": [',
    '    {"speaker": "Coordinator" | "Researcher" | "Critic", "role": string, "purpose": string, "message": string}',
    '  ],',
    '  "finalAnswer": string,',
    '  "communication": {',
    '    "handoffs": number,',
    '    "traceabilityScore": number,',
    '    "compressionScore": number,',
    '    "shape": string,',
    '    "observations": [string]',
    '  }',
    '}',
    'Guidelines:',
    '- Use exactly three visible agents: Coordinator, Researcher, Critic.',
    '- Make the handoff messages concrete and short.',
    "- Preserve how the workflow would actually feel in this provider's style, but stay neutral and practical.",
    '- Keep the final answer concise and useful.',
    '- Do not wrap JSON in markdown or code fences.',
    'Task to solve:',
    scenario
  ].join('\n\n');
}

async function callOpenAI(provider, prompt, { temperature, maxOutputTokens }) {
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: provider.model,
      messages: [
        { role: 'system', content: 'You are an assistant that outputs only valid JSON.' },
        { role: 'user', content: prompt }
      ],
      temperature,
      max_tokens: maxOutputTokens,
      response_format: { type: 'json_object' }
    })
  });

  const json = await readApiJson(response, 'OpenAI');
  const rawText = json?.choices?.[0]?.message?.content || '';
  return normalizeStructuredResult(rawText, json.usage, 'openai');
}

async function callAnthropic(provider, prompt, { temperature, maxOutputTokens }) {
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': provider.key,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      model: provider.model,
      max_tokens: maxOutputTokens,
      temperature,
      system: 'You are an assistant that outputs only valid JSON.',
      messages: [{ role: 'user', content: prompt }]
    })
  });

  const json = await readApiJson(response, 'Anthropic');
  const rawText = extractAnthropicText(json);
  return normalizeStructuredResult(rawText, json.usage, 'anthropic');
}

async function callGemini(provider, prompt, { temperature, maxOutputTokens }) {
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(provider.model)}:generateContent?key=${encodeURIComponent(provider.key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: 'You are an assistant that outputs only valid JSON.' }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature,
        maxOutputTokens,
        responseMimeType: 'application/json'
      }
    })
  });

  const json = await readApiJson(response, 'Gemini');
  const rawText = extractGeminiText(json);
  return normalizeStructuredResult(rawText, json.usageMetadata, 'gemini');
}

async function readApiJson(response, providerName) {
  const text = await response.text();
  if (!response.ok) throw new Error(`${providerName} API error ${response.status}: ${text.slice(0, 500)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${providerName} returned non-JSON response: ${text.slice(0, 500)}`);
  }
}

function extractResponseText(json) {
  if (!json) return '';
  if (typeof json.output_text === 'string') return json.output_text;
  if (typeof json?.choices?.[0]?.message?.content === 'string') return json.choices[0].message.content.trim();
  const parts = [];
  const stack = Array.isArray(json.output) ? [...json.output] : [];
  while (stack.length) {
    const item = stack.shift();
    if (!item) continue;
    if (typeof item.text === 'string') parts.push(item.text);
    if (Array.isArray(item.content)) stack.unshift(...item.content);
    if (Array.isArray(item.parts)) stack.unshift(...item.parts);
  }
  return parts.join('\n').trim();
}

function extractAnthropicText(json) {
  if (!json || !Array.isArray(json.content)) return '';
  return json.content.map((item) => item.text || '').join('\n').trim();
}

function extractGeminiText(json) {
  const parts = json?.candidates?.[0]?.content?.parts || [];
  return parts.map((part) => part.text || '').join('\n').trim();
}

function normalizeStructuredResult(rawText, usage, providerId) {
  const parsed = parseLooseJson(rawText);
  const transcript = Array.isArray(parsed?.transcript) ? parsed.transcript.map(normalizeTurn) : [];
  const communication = parsed?.communication || inferCommunication(transcript, rawText, providerId);
  const finalAnswer = String(parsed?.finalAnswer || parsed?.result || rawText || '').trim();
  return {
    rawText,
    parsed: Boolean(parsed),
    transcript,
    finalAnswer,
    communication,
    usage: normalizeUsage(usage, providerId)
  };
}

function normalizeTurn(turn) {
  return {
    speaker: turn?.speaker || turn?.name || 'Agent',
    role: turn?.role || '',
    purpose: turn?.purpose || '',
    message: turn?.message || turn?.text || ''
  };
}

function normalizeUsage(usage, providerId) {
  if (!usage) return null;
  if (providerId === 'openai') {
    return { input: usage.input_tokens ?? usage.prompt_tokens ?? null, output: usage.output_tokens ?? usage.completion_tokens ?? null, total: usage.total_tokens ?? null };
  }
  if (providerId === 'anthropic') {
    return { input: usage.input_tokens ?? null, output: usage.output_tokens ?? null, total: usage.input_tokens != null && usage.output_tokens != null ? usage.input_tokens + usage.output_tokens : null };
  }
  if (providerId === 'gemini') {
    return { input: usage.promptTokenCount ?? null, output: usage.candidatesTokenCount ?? null, total: usage.totalTokenCount ?? null };
  }
  return null;
}

function parseLooseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text.trim());
  } catch {
    const extracted = extractBalancedJson(text.trim());
    if (!extracted) return null;
    try {
      return JSON.parse(extracted);
    } catch {
      return null;
    }
  }
}

function extractBalancedJson(text) {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function inferCommunication(transcript, rawText, providerId) {
  const joined = [rawText, ...transcript.map((turn) => `${turn.speaker} ${turn.purpose} ${turn.message}`)].join(' ').toLowerCase();
  const handoffs = transcript.length > 1 ? transcript.length - 1 : countMatches(joined, ['handoff', 'handoffs', 'next agent', 'turn to', 'pass to', 'delegate']);
  const traceabilityScore = Math.max(0, Math.min(10, transcript.filter((turn) => turn.speaker).length + (countMatches(joined, ['coordinator', 'researcher', 'critic']) > 0 ? 2 : 0)));
  const compressionScore = Math.max(0, Math.min(10, 10 - Math.max(0, Math.round((rawText || '').length / 250))));
  const shape = providerId === 'openai' ? 'structured and compact' : providerId === 'gemini' ? 'expansive and explicitly staged' : 'deliberative and caveated';
  const observations = [];
  if (countMatches(joined, ['clarify', 'clarification', 'question']) > 0) observations.push('The workflow includes explicit clarification loops.');
  if (countMatches(joined, ['risk', 'edge case', 'safety', 'guardrail']) > 0) observations.push('The workflow surfaces risk and safety checks.');
  if (countMatches(joined, ['summary', 'synthesize', 'synthesis']) > 0) observations.push('The workflow ends with a synthesis step.');
  return { handoffs, traceabilityScore, compressionScore, shape, observations };
}

function countMatches(text, needles) {
  return needles.reduce((acc, needle) => acc + (text.includes(needle) ? 1 : 0), 0);
}

function buildDemoResult(provider, scenario) {
  const styles = {
    openai: {
      shape: 'structured and compact',
      opener: 'Coordinator assigns crisp subtasks and expects a short report back.',
      researcher: 'Researcher returns the minimum facts needed and avoids narration.',
      critic: 'Critic checks for missing steps and pushes the coordinator to tighten the plan.',
      final: 'Use a short launch checklist, one delegated research pass, and a final critique before shipping.'
    },
    gemini: {
      shape: 'expansive and explicitly staged',
      opener: 'Coordinator restates the goal, decomposes the work, and spells out the handoff.',
      researcher: 'Researcher expands the task into subparts and keeps the context visible.',
      critic: 'Critic walks through the plan point by point and adds a second pass for edge cases.',
      final: 'Stage the workflow with visible handoffs, a broad research pass, then a deliberate critique.'
    },
    claude: {
      shape: 'deliberative and caveated',
      opener: 'Coordinator frames the task carefully and notes the constraints up front.',
      researcher: 'Researcher is measured, references assumptions, and avoids overstating certainty.',
      critic: 'Critic focuses on gaps, risk, and what would need verification before launch.',
      final: 'Keep the workflow careful: brief the research agent, then verify the plan with a risk review.'
    }
  }[provider.id];

  const transcript = [
    { speaker: 'Coordinator', role: 'planner', purpose: 'frame the task', message: styles.opener },
    { speaker: 'Researcher', role: 'analysis', purpose: 'gather details', message: styles.researcher },
    { speaker: 'Critic', role: 'review', purpose: 'check the handoff and gaps', message: styles.critic },
    { speaker: 'Coordinator', role: 'synthesizer', purpose: 'finalize the answer', message: styles.final }
  ];

  return {
    transcript,
    finalAnswer: `${provider.label} mock run: ${styles.final} Scenario: ${scenario.slice(0, 160)}${scenario.length > 160 ? '…' : ''}`,
    communication: {
      handoffs: 3,
      traceabilityScore: provider.id === 'openai' ? 9 : 8,
      compressionScore: provider.id === 'openai' ? 9 : provider.id === 'gemini' ? 6 : 7,
      shape: styles.shape,
      observations: [
        'Three visible agents are preserved in every run.',
        provider.id === 'openai' ? 'The communication is compact and easy to scan.' : provider.id === 'gemini' ? 'The communication is broader and more explicitly staged.' : 'The communication is careful and more caveated.'
      ]
    },
    usage: {
      input: provider.id === 'openai' ? 820 : provider.id === 'gemini' ? 910 : 880,
      output: provider.id === 'openai' ? 260 : provider.id === 'gemini' ? 340 : 300,
      total: provider.id === 'openai' ? 1080 : provider.id === 'gemini' ? 1250 : 1180
    }
  };
}

function buildSummary(results, mode) {
  const sortedByLatency = [...results].sort((a, b) => (a.latencyMs || 0) - (b.latencyMs || 0));
  const sortedByHandoffs = [...results].sort((a, b) => (b.communication?.handoffs || 0) - (a.communication?.handoffs || 0));
  const fastestProvider = sortedByLatency[0]?.providerLabel || '—';
  const mostExplicitHandoffs = sortedByHandoffs[0]?.providerLabel || '—';
  const fastestExplanation = sortedByLatency[0]
    ? `${sortedByLatency[0].providerLabel} was quickest in this run at ${sortedByLatency[0].latencyMs} ms.`
    : 'No result available.';
  const handoffExplanation = sortedByHandoffs[0]
    ? `${sortedByHandoffs[0].providerLabel} surfaced the most explicit handoffs.`
    : 'No result available.';

  const sharedObservations = [];
  if (results.every((result) => (result.transcript || []).length >= 3)) {
    sharedObservations.push('All providers were prompted into the same 3-agent structure, which makes the communication style directly comparable.');
  }
  if (results.some((result) => result.mode === 'live')) {
    sharedObservations.push('Live runs expose real latency and token usage; demo runs keep the comparison shape but mock the numbers.');
  }
  if (results.some((result) => result.parsed)) {
    sharedObservations.push('At least one provider returned parseable structured JSON, making handoff analysis easier.');
  }

  const providerDifferences = results.map((result) => {
    const handoffs = result.communication?.handoffs ?? '—';
    const shape = result.communication?.shape || '—';
    return `${result.providerLabel}: ${shape}, ${handoffs} handoffs, ${result.parsed ? 'structured output' : 'raw output'}.`;
  });

  return { fastestProvider, fastestExplanation, mostExplicitHandoffs, handoffExplanation, sharedObservations, providerDifferences, mode };
}

function clampNumber(value, min, max, fallback, integer = false) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clipped = Math.min(max, Math.max(min, n));
  return integer ? Math.round(clipped) : clipped;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload, null, 2));
}

function sendHtml(res, html) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw.trim() ? JSON.parse(raw) : {};
}
