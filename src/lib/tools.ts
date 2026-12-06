/**
 * ============================================================================
 *  teamz tool registry — real tools agents can call from the browser.
 * ============================================================================
 *
 *  Shape ported from mem20crewz `Skills.execute`: `executeTool()` returns
 *  `{ ok, output, tool }` and errors surface in the result — they are never
 *  thrown — so the tool loop can feed a failure back to the model as an
 *  observation and let it recover. Unknown tools late-bind the same way:
 *  the registry answers "unknown tool" instead of crashing the caller.
 *
 *  Tools run in the browser with plain `fetch` against CORS-enabled, keyless
 *  public APIs (Wikipedia REST, Open-Meteo), plus a local calculator with a
 *  hand-written parser — never `eval()`. No API keys, no server, no secrets.
 */

export interface ToolResult {
  ok: boolean;
  output: string;
  tool: string;
}

export interface ToolDefinition {
  /** Stable machine id, e.g. `wikipedia`. Stored on the agent. */
  name: string;
  /** Short human label for the settings panel. */
  label: string;
  /** One line for the settings panel. */
  description: string;
  /** What the model passes as `args` — shown in the system prompt. */
  usage: string;
  /** Runs the tool. Receives the model's `args` string, returns plain text. */
  run: (args: string) => Promise<string>;
}

const registry = new Map<string, ToolDefinition>();

export function registerTool(def: ToolDefinition): void {
  registry.set(def.name, def);
}

export function getTool(name: string): ToolDefinition | undefined {
  return registry.get(name);
}

export function listTools(): ToolDefinition[] {
  return [...registry.values()];
}

/** Names of the tools an agent has enabled, filtered to registered tools. */
export function enabledToolNames(enabledTools: string[] | undefined): string[] {
  if (!enabledTools) return [];
  return enabledTools.filter((name) => registry.has(name));
}

/**
 * One-line-per-tool inventory, in the shape the model sees in its system
 * prompt. Only the tools this agent may use are listed.
 */
export function inventoryText(names: string[]): string {
  return names
    .map((name) => {
      const def = registry.get(name);
      if (!def) return null;
      return `- ${def.name}: ${def.description} Args: ${def.usage}`;
    })
    .filter((line): line is string => line !== null)
    .join('\n');
}

/**
 * Run one tool. Never throws: an unknown tool, a network failure, or a
 * tool-side error all come back as `{ ok: false, output }` so the loop can
 * feed the failure to the model as an observation.
 */
export async function executeTool(name: string, args: string): Promise<ToolResult> {
  const def = registry.get(name);
  if (!def) {
    const known = [...registry.keys()].join(', ') || 'none registered';
    return {
      ok: false,
      output: `unknown tool: ${name}. Available tools: ${known}.`,
      tool: name,
    };
  }
  try {
    const output = await def.run(args);
    return { ok: true, output, tool: name };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, output: `${name} failed: ${message}`, tool: name };
  }
}

/* ---------------------------------------------------------------------------
 * Calculator — local, no network. Small recursive-descent parser:
 * numbers, + - * / % ^, parentheses, unary minus, sqrt/abs/min/max and the
 * constants pi/e. Anything it cannot parse is an error, never a guess.
 * ------------------------------------------------------------------------- */

type Token =
  | { kind: 'num'; value: number }
  | { kind: 'op'; value: string }
  | { kind: 'ident'; value: string }
  | { kind: 'lparen' }
  | { kind: 'rparen' }
  | { kind: 'comma' };

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === ' ' || ch === '\t') {
      i++;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      let num = '';
      while (i < input.length && ((input[i] >= '0' && input[i] <= '9') || input[i] === '.')) {
        num += input[i++];
      }
      const value = Number(num);
      if (!Number.isFinite(value)) throw new Error(`not a number: ${num}`);
      tokens.push({ kind: 'num', value });
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
      let ident = '';
      while (i < input.length && /[a-zA-Z]/.test(input[i])) ident += input[i++];
      tokens.push({ kind: 'ident', value: ident.toLowerCase() });
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === '^') {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma' });
      i++;
      continue;
    }
    throw new Error(`unexpected character: ${ch}`);
  }
  return tokens;
}

const FUNCTIONS: Record<string, (...args: number[]) => number> = {
  sqrt: (x) => {
    if (x < 0) throw new Error('sqrt of a negative number');
    return Math.sqrt(x);
  },
  abs: (x) => Math.abs(x),
  min: (...xs) => Math.min(...xs),
  max: (...xs) => Math.max(...xs),
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
  round: (x) => Math.round(x),
};

const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E };

/** Parse and evaluate a math expression. Throws on anything invalid. */
export function evaluateExpression(input: string): number {
  const expr = input.trim();
  if (!expr) throw new Error('empty expression');
  const tokens = tokenize(expr);
  let pos = 0;

  const peek = (): Token | undefined => tokens[pos];
  const next = (): Token | undefined => tokens[pos++];

  function parseExpr(): number {
    let value = parseTerm();
    for (;;) {
      const t = peek();
      if (t?.kind === 'op' && (t.value === '+' || t.value === '-')) {
        next();
        const rhs = parseTerm();
        value = t.value === '+' ? value + rhs : value - rhs;
      } else {
        return value;
      }
    }
  }

  function parseTerm(): number {
    let value = parseFactor();
    for (;;) {
      const t = peek();
      if (t?.kind === 'op' && (t.value === '*' || t.value === '/' || t.value === '%')) {
        next();
        const rhs = parseFactor();
        if (t.value === '*') value *= rhs;
        else if (t.value === '/') {
          if (rhs === 0) throw new Error('division by zero');
          value /= rhs;
        } else {
          if (rhs === 0) throw new Error('modulo by zero');
          value %= rhs;
        }
      } else {
        return value;
      }
    }
  }

  // ^ is right-associative: 2^3^2 = 2^(3^2).
  function parseFactor(): number {
    const base = parseUnary();
    const t = peek();
    if (t?.kind === 'op' && t.value === '^') {
      next();
      return Math.pow(base, parseFactor());
    }
    return base;
  }

  function parseUnary(): number {
    const t = peek();
    if (t?.kind === 'op' && t.value === '-') {
      next();
      return -parseUnary();
    }
    if (t?.kind === 'op' && t.value === '+') {
      next();
      return parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    const t = next();
    if (!t) throw new Error('unexpected end of expression');
    if (t.kind === 'num') return t.value;
    if (t.kind === 'lparen') {
      const value = parseExpr();
      const close = next();
      if (!close || close.kind !== 'rparen') throw new Error('missing closing parenthesis');
      return value;
    }
    if (t.kind === 'ident') {
      if (t.value in CONSTANTS && peek()?.kind !== 'lparen') return CONSTANTS[t.value];
      const fn = FUNCTIONS[t.value];
      if (!fn) throw new Error(`unknown function or constant: ${t.value}`);
      const open = next();
      if (!open || open.kind !== 'lparen') throw new Error(`expected ( after ${t.value}`);
      const args: number[] = [];
      if (peek()?.kind !== 'rparen') {
        args.push(parseExpr());
        while (peek()?.kind === 'comma') {
          next();
          args.push(parseExpr());
        }
      }
      const close = next();
      if (!close || close.kind !== 'rparen') throw new Error(`missing ) after ${t.value}(`);
      return fn(...args);
    }
    throw new Error(`unexpected token: ${t.kind}`);
  }

  const value = parseExpr();
  if (pos < tokens.length) throw new Error('trailing characters after expression');
  if (!Number.isFinite(value)) throw new Error('result is not a finite number');
  return value;
}

async function runCalculator(args: string): Promise<string> {
  const value = evaluateExpression(args);
  const shown = Number.isInteger(value) ? String(value) : String(Math.round(value * 1e10) / 1e10);
  return `${args.trim()} = ${shown}`;
}

/* ---------------------------------------------------------------------------
 * Wikipedia — keyless REST summary API, CORS-enabled.
 * Tries the query as a page title first; on a miss, falls back to the
 * OpenSearch API to find the best-matching title, then summarises that.
 * ------------------------------------------------------------------------- */

const WIKI_SUMMARY = 'https://en.wikipedia.org/api/rest_v1/page/summary/';
const WIKI_SEARCH = 'https://en.wikipedia.org/w/api.php';

interface WikiSummary {
  title?: string;
  extract?: string;
  content_urls?: { desktop?: { page?: string } };
}

async function fetchWikiSummary(title: string): Promise<WikiSummary | null> {
  const res = await fetch(`${WIKI_SUMMARY}${encodeURIComponent(title)}`, {
    headers: { Accept: 'application/json' },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Wikipedia returned ${res.status}`);
  return (await res.json()) as WikiSummary;
}

async function runWikipedia(args: string): Promise<string> {
  const query = args.trim();
  if (!query) throw new Error('wikipedia needs a search term, e.g. "Ada Lovelace"');
  let summary = await fetchWikiSummary(query);
  if (!summary) {
    const searchUrl =
      `${WIKI_SEARCH}?action=opensearch&search=${encodeURIComponent(query)}` +
      '&limit=1&namespace=0&format=json&origin=*';
    const res = await fetch(searchUrl, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`Wikipedia search returned ${res.status}`);
    const data = (await res.json()) as unknown;
    const titles = Array.isArray(data) && Array.isArray(data[1]) ? (data[1] as unknown[]) : [];
    const best = titles.find((t): t is string => typeof t === 'string');
    if (!best) return `No Wikipedia article found for "${query}".`;
    summary = await fetchWikiSummary(best);
    if (!summary) return `No Wikipedia article found for "${query}".`;
  }
  const extract = (summary.extract ?? '').trim();
  const url = summary.content_urls?.desktop?.page ?? '';
  const head = summary.title ? `${summary.title}` : query;
  const body = extract ? extract.slice(0, 1200) : 'No summary available for this article.';
  return url ? `${head}\n${body}\nRead more: ${url}` : `${head}\n${body}`;
}

/* ---------------------------------------------------------------------------
 * Weather — keyless Open-Meteo, CORS-enabled. Geocoding API turns a place
 * name into coordinates, then the forecast API returns current conditions
 * plus a 3-day outlook.
 * ------------------------------------------------------------------------- */

const GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search';
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';

const WMO_CODE: Record<number, string> = {
  0: 'clear sky',
  1: 'mainly clear',
  2: 'partly cloudy',
  3: 'overcast',
  45: 'fog',
  48: 'depositing rime fog',
  51: 'light drizzle',
  53: 'moderate drizzle',
  55: 'dense drizzle',
  56: 'light freezing drizzle',
  57: 'dense freezing drizzle',
  61: 'slight rain',
  63: 'moderate rain',
  65: 'heavy rain',
  66: 'light freezing rain',
  67: 'heavy freezing rain',
  71: 'slight snow',
  73: 'moderate snow',
  75: 'heavy snow',
  77: 'snow grains',
  80: 'slight rain showers',
  81: 'moderate rain showers',
  82: 'violent rain showers',
  85: 'slight snow showers',
  86: 'heavy snow showers',
  95: 'thunderstorm',
  96: 'thunderstorm with slight hail',
  99: 'thunderstorm with heavy hail',
};

function describeWeather(code: number): string {
  return WMO_CODE[code] ?? `weather code ${code}`;
}

interface GeocodeHit {
  name?: string;
  country?: string;
  admin1?: string;
  latitude?: number;
  longitude?: number;
}

async function runWeather(args: string): Promise<string> {
  const place = args.trim();
  if (!place) throw new Error('weather needs a place name, e.g. "Denver"');
  const geoUrl = `${GEOCODE_URL}?name=${encodeURIComponent(place)}&count=1&language=en&format=json`;
  const geoRes = await fetch(geoUrl, { headers: { Accept: 'application/json' } });
  if (!geoRes.ok) throw new Error(`Open-Meteo geocoding returned ${geoRes.status}`);
  const geo = (await geoRes.json()) as { results?: GeocodeHit[] };
  const hit = geo.results?.[0];
  if (!hit || typeof hit.latitude !== 'number' || typeof hit.longitude !== 'number') {
    return `Could not find a place called "${place}".`;
  }
  const label = [hit.name, hit.admin1, hit.country].filter(Boolean).join(', ');
  const fcUrl =
    `${FORECAST_URL}?latitude=${hit.latitude}&longitude=${hit.longitude}` +
    '&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code' +
    '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
    '&timezone=auto&forecast_days=3';
  const fcRes = await fetch(fcUrl, { headers: { Accept: 'application/json' } });
  if (!fcRes.ok) throw new Error(`Open-Meteo forecast returned ${fcRes.status}`);
  const fc = (await fcRes.json()) as {
    current?: {
      temperature_2m?: number;
      relative_humidity_2m?: number;
      apparent_temperature?: number;
      wind_speed_10m?: number;
      weather_code?: number;
    };
    daily?: {
      time?: string[];
      temperature_2m_max?: (number | null)[];
      temperature_2m_min?: (number | null)[];
      precipitation_probability_max?: (number | null)[];
    };
  };
  const cur = fc.current ?? {};
  const lines: string[] = [`Weather in ${label}:`];
  const now: string[] = [];
  if (typeof cur.temperature_2m === 'number') {
    now.push(
      typeof cur.apparent_temperature === 'number'
        ? `${cur.temperature_2m}°C (feels like ${cur.apparent_temperature}°C)`
        : `${cur.temperature_2m}°C`,
    );
  }
  if (typeof cur.weather_code === 'number') now.push(describeWeather(cur.weather_code));
  if (typeof cur.relative_humidity_2m === 'number') now.push(`humidity ${cur.relative_humidity_2m}%`);
  if (typeof cur.wind_speed_10m === 'number') now.push(`wind ${cur.wind_speed_10m} km/h`);
  lines.push(now.length ? `Now: ${now.join(', ')}.` : 'Current conditions unavailable.');
  const daily = fc.daily;
  const days = daily?.time ?? [];
  for (let i = 0; i < Math.min(days.length, 3); i++) {
    const hi = daily?.temperature_2m_max?.[i];
    const lo = daily?.temperature_2m_min?.[i];
    const pop = daily?.precipitation_probability_max?.[i];
    const parts: string[] = [];
    if (typeof hi === 'number' && typeof lo === 'number') parts.push(`${lo}°C – ${hi}°C`);
    if (typeof pop === 'number') parts.push(`${pop}% chance of precipitation`);
    if (parts.length) lines.push(`${days[i]}: ${parts.join(', ')}.`);
  }
  return lines.join('\n');
}

/* ---------------------------------------------------------------------------
 * Built-in tools, registered on import.
 * ------------------------------------------------------------------------- */

registerTool({
  name: 'wikipedia',
  label: 'Wikipedia',
  description: 'Look up a topic on Wikipedia and return a short summary.',
  usage: 'a search term, e.g. "Ada Lovelace"',
  run: runWikipedia,
});

registerTool({
  name: 'weather',
  label: 'Weather',
  description: 'Current weather and a 3-day outlook for any place on Earth.',
  usage: 'a place name, e.g. "Denver"',
  run: runWeather,
});

registerTool({
  name: 'calculator',
  label: 'Calculator',
  description: 'Evaluate a math expression (no network, runs locally).',
  usage: 'a math expression, e.g. "2 + 3 * 4"',
  run: runCalculator,
});
/* ---------------------------------------------------------------------------
 * Reference tools — dictionaries, countries, money, time, space, papers,
 * books, facts and predictions from keyless public APIs.
 * ------------------------------------------------------------------------- */

async function ref_fetchJson(url: string, service: string): Promise<unknown> {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${service} returned ${res.status}`);
  return (await res.json()) as unknown;
}

async function ref_fetchJsonOrNull(url: string, service: string): Promise<unknown | null> {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${service} returned ${res.status}`);
  return (await res.json()) as unknown;
}

function ref_wordList(items: unknown, limit: number): string[] {
  if (!Array.isArray(items)) return [];
  const words: string[] = [];
  for (const item of items) {
    const w = (item as { word?: unknown } | null)?.word;
    if (typeof w === 'string' && w) words.push(w);
    if (words.length >= limit) break;
  }
  return words;
}

function ref_parseLatLng(args: string, tool: string, example: string): { lat: number; lng: number } {
  const m = args.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) {
    throw new Error(`${tool} needs latitude and longitude, e.g. "${example}"`);
  }
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new Error(
      `${tool} needs a latitude between -90 and 90 and a longitude between -180 and 180, e.g. "${example}"`,
    );
  }
  return { lat, lng };
}

function ref_decodeHtml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_m: string, code: string) => String.fromCharCode(Number(code)));
}

function ref_dayOfYear(year: number, month: number, day: number): number {
  const start = Date.UTC(year, 0, 1);
  const date = Date.UTC(year, month - 1, day);
  return Math.round((date - start) / 86400000) + 1;
}

function ref_formatInt(n: number): string {
  return new Intl.NumberFormat('en-US').format(n);
}

function ref_singleWord(args: string, tool: string, example: string): string {
  const word = args.trim().split(/\s+/)[0] ?? '';
  if (!word || !/^[A-Za-z][A-Za-z-]*$/.test(word)) {
    throw new Error(`${tool} needs a single word, e.g. "${example}"`);
  }
  return word;
}

interface RefDictionaryMeaning {
  partOfSpeech?: string;
  definitions?: { definition?: string }[];
}

interface RefDictionaryEntry {
  word?: string;
  meanings?: RefDictionaryMeaning[];
}

async function ref_runDictionary(args: string): Promise<string> {
  const word = ref_singleWord(args, 'dictionary', 'serendipity');
  const data = await ref_fetchJsonOrNull(
    `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`,
    'Dictionary API',
  );
  if (!data || !Array.isArray(data) || data.length === 0) {
    return `No dictionary entry found for "${word}".`;
  }
  const entry = data[0] as RefDictionaryEntry;
  const lines: string[] = [`${entry.word ?? word}:`];
  for (const meaning of (entry.meanings ?? []).slice(0, 3)) {
    for (const def of (meaning.definitions ?? []).slice(0, 2)) {
      if (def.definition) lines.push(`- (${meaning.partOfSpeech ?? 'unknown'}) ${def.definition}`);
    }
  }
  if (lines.length === 1) return `No definitions found for "${word}".`;
  return lines.join('\n').slice(0, 2000);
}

async function ref_runWordRelated(args: string): Promise<string> {
  const word = ref_singleWord(args, 'word_related', 'happy');
  const [synData, relData] = await Promise.all([
    ref_fetchJson(`https://api.datamuse.com/words?rel_syn=${encodeURIComponent(word)}`, 'Datamuse'),
    ref_fetchJson(`https://api.datamuse.com/words?ml=${encodeURIComponent(word)}`, 'Datamuse'),
  ]);
  const synonyms = ref_wordList(synData, 10);
  const related = ref_wordList(relData, 10);
  if (synonyms.length === 0 && related.length === 0) {
    return `No synonyms or related words found for "${word}".`;
  }
  const lines: string[] = [`Words related to "${word}":`];
  if (synonyms.length) lines.push(`Synonyms: ${synonyms.join(', ')}.`);
  if (related.length) lines.push(`Related: ${related.join(', ')}.`);
  return lines.join('\n');
}

interface RefCountry {
  id?: string;
  iso2Code?: string;
  name?: string;
  capitalCity?: string;
  region?: { value?: string };
  incomeLevel?: { value?: string };
  latitude?: string;
  longitude?: string;
}

async function ref_runCountries(args: string): Promise<string> {
  const name = args.trim();
  if (!name) throw new Error('countries needs a country name, e.g. "France"');
  const data = await ref_fetchJson(
    'https://api.worldbank.org/v2/country/?format=json&per_page=300',
    'World Bank',
  );
  const list = (Array.isArray(data) && Array.isArray(data[1]) ? data[1] : []) as RefCountry[];
  const q = name.toLowerCase();
  const hit =
    list.find((c) => typeof c.name === 'string' && c.name.toLowerCase() === q) ??
    list.find((c) => c.iso2Code?.toLowerCase() === q || c.id?.toLowerCase() === q) ??
    list.find((c) => typeof c.name === 'string' && c.name.toLowerCase().includes(q));
  if (!hit || !hit.name) return `Could not find a country called "${name}".`;
  let population: number | null = null;
  if (hit.id) {
    try {
      const popData = await ref_fetchJson(
        `https://api.worldbank.org/v2/country/${hit.id}/indicator/SP.POP.TOTL?format=json&date=2024&per_page=1`,
        'World Bank',
      );
      const rows = Array.isArray(popData) && Array.isArray(popData[1]) ? popData[1] : [];
      const value = (rows[0] as { value?: unknown } | undefined)?.value;
      if (typeof value === 'number') population = value;
    } catch {
      population = null;
    }
  }
  const lines: string[] = [`${hit.name}:`];
  if (hit.capitalCity) lines.push(`Capital: ${hit.capitalCity}.`);
  if (hit.region?.value) lines.push(`Region: ${hit.region.value}.`);
  if (hit.incomeLevel?.value) lines.push(`Income level: ${hit.incomeLevel.value}.`);
  if (population !== null) lines.push(`Population (2024): ${ref_formatInt(population)}.`);
  if (hit.latitude && hit.longitude) lines.push(`Coordinates: ${hit.latitude}, ${hit.longitude}.`);
  return lines.join('\n');
}

const REF_MAJOR_CURRENCIES = ['EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'CHF', 'CNY', 'INR', 'MXN', 'BRL'];

async function ref_runExchangeRates(args: string): Promise<string> {
  const code = args.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) {
    throw new Error('exchange_rates needs a 3-letter currency code, e.g. "USD"');
  }
  const data = (await ref_fetchJson(
    `https://api.frankfurter.app/latest?from=${code}`,
    'Frankfurter',
  )) as { date?: string; rates?: Record<string, number> };
  const rates = data.rates ?? {};
  const lines: string[] = [`Exchange rates for 1 ${code}${data.date ? ` (${data.date})` : ''}:`];
  for (const cur of REF_MAJOR_CURRENCIES) {
    if (typeof rates[cur] === 'number') lines.push(`1 ${code} = ${rates[cur]} ${cur}`);
  }
  if (lines.length === 1) return `No exchange rates found for "${code}". Check the currency code, e.g. "USD".`;
  return lines.join('\n');
}

async function ref_runCurrencyConvert(args: string): Promise<string> {
  const m = args.trim().match(/^([\d.]+)\s+([A-Za-z]{3})\s+to\s+([A-Za-z]{3})$/i);
  if (!m) {
    throw new Error('currency_convert needs an amount and two currency codes, e.g. "100 USD to EUR"');
  }
  const amount = Number(m[1]);
  const from = m[2].toUpperCase();
  const to = m[3].toUpperCase();
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('currency_convert needs a positive amount, e.g. "100 USD to EUR"');
  }
  const data = (await ref_fetchJson(
    `https://api.frankfurter.app/latest?amount=${amount}&from=${from}&to=${to}`,
    'Frankfurter',
  )) as { date?: string; rates?: Record<string, number> };
  const converted = data.rates?.[to];
  if (typeof converted !== 'number') {
    return `Could not convert ${amount} ${from} to ${to}. Check the currency codes, e.g. "100 USD to EUR".`;
  }
  const rounded = Math.round(converted * 100) / 100;
  return `${amount} ${from} = ${rounded} ${to}${data.date ? ` (rate on ${data.date})` : ''}.`;
}

async function ref_runHolidays(args: string): Promise<string> {
  const m = args.trim().match(/^(\d{4})\s+([A-Za-z]{2})$/);
  if (!m) {
    throw new Error('holidays needs a year and a 2-letter country code, e.g. "2026 US"');
  }
  const year = m[1];
  const code = m[2].toUpperCase();
  const data = (await ref_fetchJson(
    `https://date.nager.at/api/v3/publicholidays/${year}/${code}`,
    'Nager Date',
  )) as { date?: string; name?: string; localName?: string }[];
  if (!Array.isArray(data) || data.length === 0) {
    return `No public holidays found for ${code} in ${year}.`;
  }
  const lines: string[] = [`Public holidays in ${code}, ${year}:`];
  for (const h of data) {
    if (h.date && h.name) lines.push(`${h.date} — ${h.name}`);
  }
  return lines.join('\n').slice(0, 2000);
}

async function ref_runWorldTime(args: string): Promise<string> {
  const zone = args.trim();
  if (!zone || !/^[A-Za-z0-9/_+-]+$/.test(zone)) {
    throw new Error('world_time needs a timezone name, e.g. "America/Denver"');
  }
  const data = (await ref_fetchJson(
    `https://timeapi.io/api/time/current/zone?timeZone=${encodeURIComponent(zone)}`,
    'TimeAPI',
  )) as {
    year?: number;
    month?: number;
    day?: number;
    hour?: number;
    minute?: number;
    seconds?: number;
    dateTime?: string;
    timeZone?: string;
    dayOfWeek?: string;
    dstActive?: boolean;
  };
  if (
    typeof data.year !== 'number' ||
    typeof data.month !== 'number' ||
    typeof data.day !== 'number' ||
    typeof data.hour !== 'number' ||
    typeof data.minute !== 'number'
  ) {
    return `Could not get the time for timezone "${zone}". Check the name, e.g. "America/Denver".`;
  }
  const localMs = Date.UTC(data.year, data.month - 1, data.day, data.hour, data.minute, data.seconds ?? 0);
  const offsetMin = Math.round((localMs - Date.now()) / 60000 / 15) * 15;
  const sign = offsetMin < 0 ? '-' : '+';
  const absMin = Math.abs(offsetMin);
  const offset = `UTC${sign}${String(Math.floor(absMin / 60)).padStart(2, '0')}:${String(absMin % 60).padStart(2, '0')}`;
  const hh = String(data.hour).padStart(2, '0');
  const mm = String(data.minute).padStart(2, '0');
  const lines = [
    `Local time in ${data.timeZone ?? zone}: ${data.year}-${String(data.month).padStart(2, '0')}-${String(data.day).padStart(2, '0')} ${hh}:${mm}${data.dayOfWeek ? ` (${data.dayOfWeek})` : ''}.`,
    `UTC offset: ${offset}.`,
    `Day ${ref_dayOfYear(data.year, data.month, data.day)} of ${data.year}.`,
  ];
  if (typeof data.dstActive === 'boolean') {
    lines.push(`Daylight saving time: ${data.dstActive ? 'active' : 'not active'}.`);
  }
  return lines.join('\n');
}

async function ref_runSunriseSunset(args: string): Promise<string> {
  const { lat, lng } = ref_parseLatLng(args, 'sunrise_sunset', '39.74,-104.99');
  const data = (await ref_fetchJson(
    `https://api.sunrise-sunset.org/json?lat=${lat}&lng=${lng}&formatted=0`,
    'Sunrise-Sunset',
  )) as {
    results?: { sunrise?: string; sunset?: string; solar_noon?: string; day_length?: number };
  };
  const r = data.results ?? {};
  if (!r.sunrise || !r.sunset) return `Could not get sunrise and sunset for ${lat},${lng}.`;
  const lines = [`Sun times for ${lat}, ${lng} (UTC):`];
  lines.push(`Sunrise: ${r.sunrise}.`);
  lines.push(`Sunset: ${r.sunset}.`);
  if (r.solar_noon) lines.push(`Solar noon: ${r.solar_noon}.`);
  if (typeof r.day_length === 'number') {
    const hours = Math.floor(r.day_length / 3600);
    const minutes = Math.round((r.day_length % 3600) / 60);
    lines.push(`Day length: ${hours}h ${minutes}m.`);
  }
  return lines.join('\n');
}

async function ref_runIssLocation(_args: string): Promise<string> {
  const data = (await ref_fetchJson(
    'https://api.wheretheiss.at/v1/satellites/25544',
    'Where The ISS At',
  )) as {
    latitude?: number;
    longitude?: number;
    altitude?: number;
    velocity?: number;
    visibility?: string;
  };
  if (typeof data.latitude !== 'number' || typeof data.longitude !== 'number') {
    return 'Could not get the current ISS location.';
  }
  const lines = ['International Space Station right now:'];
  lines.push(`Latitude: ${data.latitude.toFixed(2)}, longitude: ${data.longitude.toFixed(2)}.`);
  if (typeof data.altitude === 'number') lines.push(`Altitude: ${data.altitude.toFixed(1)} km.`);
  if (typeof data.velocity === 'number') {
    lines.push(`Velocity: ${ref_formatInt(Math.round(data.velocity))} km/h.`);
  }
  if (data.visibility) lines.push(`Visibility: ${data.visibility}.`);
  return lines.join('\n');
}

async function ref_runHackerNews(args: string): Promise<string> {
  const query = args.trim();
  if (!query) throw new Error('hacker_news needs a search query, e.g. "rust"');
  const data = (await ref_fetchJson(
    `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=5`,
    'Hacker News',
  )) as { hits?: { title?: string; points?: number; url?: string; objectID?: string }[] };
  const hits = (data.hits ?? []).filter((h) => h.title);
  if (hits.length === 0) return `No Hacker News stories found for "${query}".`;
  const lines: string[] = [`Top Hacker News stories for "${query}":`];
  hits.slice(0, 5).forEach((h, i) => {
    const link = h.url ?? `https://news.ycombinator.com/item?id=${h.objectID ?? ''}`;
    lines.push(`${i + 1}. ${h.title} (${typeof h.points === 'number' ? `${h.points} points` : 'no points'}) — ${link}`);
  });
  return lines.join('\n').slice(0, 2000);
}

async function ref_runGithubRepo(args: string): Promise<string> {
  const query = args.trim();
  if (!query) throw new Error('github_repo needs a search query, e.g. "machine learning"');
  let data: unknown;
  try {
    data = await ref_fetchJson(
      `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=5&sort=stars`,
      'GitHub',
    );
  } catch (err) {
    throw new Error(
      `GitHub search failed: ${err instanceof Error ? err.message : 'unknown error'} (unauthenticated GitHub requests are rate-limited)`,
    );
  }
  const items = (data as { items?: { full_name?: string; stargazers_count?: number; description?: string; html_url?: string }[] }).items ?? [];
  if (items.length === 0) return `No GitHub repositories found for "${query}".`;
  const lines: string[] = [`Top GitHub repositories for "${query}":`];
  items.slice(0, 5).forEach((r, i) => {
    const stars = typeof r.stargazers_count === 'number' ? ` — ${ref_formatInt(r.stargazers_count)} stars` : '';
    lines.push(`${i + 1}. ${r.full_name ?? 'unknown'}${stars}`);
    if (r.description) lines.push(`   ${r.description}`);
    if (r.html_url) lines.push(`   ${r.html_url}`);
  });
  return lines.join('\n').slice(0, 2000);
}

async function ref_runGithubUser(args: string): Promise<string> {
  const username = args.trim();
  if (!username || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(username)) {
    throw new Error('github_user needs a GitHub username, e.g. "torvalds"');
  }
  let data: unknown;
  try {
    data = await ref_fetchJsonOrNull(`https://api.github.com/users/${encodeURIComponent(username)}`, 'GitHub');
  } catch (err) {
    throw new Error(
      `GitHub user lookup failed: ${err instanceof Error ? err.message : 'unknown error'} (unauthenticated GitHub requests are rate-limited)`,
    );
  }
  if (!data) return `No GitHub user named "${username}" found.`;
  const u = data as {
    login?: string;
    name?: string;
    bio?: string;
    public_repos?: number;
    followers?: number;
    following?: number;
    html_url?: string;
  };
  const lines: string[] = [`${u.name ?? u.login ?? username} (@${u.login ?? username}):`];
  if (u.bio) lines.push(u.bio);
  if (typeof u.public_repos === 'number') lines.push(`Public repos: ${u.public_repos}.`);
  if (typeof u.followers === 'number') lines.push(`Followers: ${ref_formatInt(u.followers)}.`);
  if (typeof u.following === 'number') lines.push(`Following: ${ref_formatInt(u.following)}.`);
  if (u.html_url) lines.push(u.html_url);
  return lines.join('\n');
}

async function ref_runCrossref(args: string): Promise<string> {
  const query = args.trim();
  if (!query) throw new Error('crossref needs a search query, e.g. "memory consolidation"');
  const data = (await ref_fetchJson(
    `https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=5`,
    'Crossref',
  )) as {
    message?: {
      items?: {
        title?: string[];
        author?: { family?: string; given?: string }[];
        published?: { 'date-parts'?: number[][] };
        created?: { 'date-parts'?: number[][] };
        DOI?: string;
      }[];
    };
  };
  const items = (data.message?.items ?? []).filter((w) => w.title?.[0]);
  if (items.length === 0) return `No scholarly works found for "${query}".`;
  const lines: string[] = [`Top scholarly works for "${query}":`];
  items.slice(0, 5).forEach((w, i) => {
    const year =
      w.published?.['date-parts']?.[0]?.[0] ?? w.created?.['date-parts']?.[0]?.[0] ?? 'unknown year';
    const authors = (w.author ?? [])
      .map((a) => [a.given, a.family].filter(Boolean).join(' '))
      .filter(Boolean)
      .slice(0, 3)
      .join(', ');
    lines.push(`${i + 1}. ${w.title?.[0]} (${year})${authors ? ` — ${authors}` : ''}`);
    if (w.DOI) lines.push(`   https://doi.org/${w.DOI}`);
  });
  return lines.join('\n').slice(0, 2000);
}

async function ref_runOpenLibrary(args: string): Promise<string> {
  const query = args.trim();
  if (!query) throw new Error('open_library needs a search query, e.g. "Dune"');
  const data = (await ref_fetchJson(
    `https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&limit=5`,
    'Open Library',
  )) as {
    docs?: { title?: string; author_name?: string[]; first_publish_year?: number }[];
  };
  const docs = (data.docs ?? []).filter((d) => d.title);
  if (docs.length === 0) return `No books found for "${query}".`;
  const lines: string[] = [`Top books for "${query}":`];
  docs.slice(0, 5).forEach((b, i) => {
    const authors = (b.author_name ?? []).slice(0, 3).join(', ');
    const year = typeof b.first_publish_year === 'number' ? ` (first published ${b.first_publish_year})` : '';
    lines.push(`${i + 1}. ${b.title}${authors ? ` — ${authors}` : ''}${year}`);
  });
  return lines.join('\n').slice(0, 2000);
}

async function ref_runQuotes(_args: string): Promise<string> {
  const data = (await ref_fetchJson('https://dummyjson.com/quotes/random', 'DummyJSON')) as {
    quote?: string;
    author?: string;
  };
  if (!data.quote) return 'Could not fetch a quote right now.';
  return `"${data.quote}" — ${data.author ?? 'Unknown'}`;
}

async function ref_runTrivia(_args: string): Promise<string> {
  const data = (await ref_fetchJson(
    'https://opentdb.com/api.php?amount=1&type=multiple',
    'Open Trivia Database',
  )) as {
    results?: {
      category?: string;
      question?: string;
      correct_answer?: string;
      incorrect_answers?: string[];
    }[];
  };
  const item = (data.results ?? [])[0];
  if (!item?.question || !item.correct_answer) return 'Could not fetch a trivia question right now.';
  const lines: string[] = [];
  if (item.category) lines.push(`Category: ${ref_decodeHtml(item.category)}`);
  lines.push(`Question: ${ref_decodeHtml(item.question)}`);
  lines.push(`Correct answer: ${ref_decodeHtml(item.correct_answer)}`);
  const wrong = (item.incorrect_answers ?? []).map((a) => ref_decodeHtml(a)).filter(Boolean);
  if (wrong.length) lines.push(`Wrong options: ${wrong.join(', ')}.`);
  return lines.join('\n');
}

async function ref_runChuckNorrisJoke(_args: string): Promise<string> {
  const data = (await ref_fetchJson(
    'https://api.chucknorris.io/jokes/random',
    'Chuck Norris API',
  )) as { value?: string; categories?: string[] };
  if (!data.value) return 'Could not fetch a joke right now.';
  return data.value;
}

async function ref_runAdvice(_args: string): Promise<string> {
  const data = (await ref_fetchJson('https://api.adviceslip.com/advice', 'Advice Slip')) as {
    slip?: { id?: number; advice?: string };
  };
  if (!data.slip?.advice) return 'Could not fetch advice right now.';
  return typeof data.slip.id === 'number'
    ? `Advice #${data.slip.id}: ${data.slip.advice}`
    : data.slip.advice;
}

async function ref_runCatFact(_args: string): Promise<string> {
  const data = (await ref_fetchJson('https://catfact.ninja/fact', 'Cat Facts')) as { fact?: string };
  if (!data.fact) return 'Could not fetch a cat fact right now.';
  return data.fact;
}

async function ref_runBored(_args: string): Promise<string> {
  const data = (await ref_fetchJson('https://www.boredapi.com/api/activity', 'Bored API')) as {
    activity?: string;
    type?: string;
    participants?: number;
  };
  if (!data.activity) return 'Could not fetch an activity right now.';
  const lines = [`Activity: ${data.activity}`];
  if (data.type) lines.push(`Type: ${data.type}.`);
  if (typeof data.participants === 'number') {
    lines.push(`Participants: ${data.participants}.`);
  }
  return lines.join('\n');
}

async function ref_runAgePredict(args: string): Promise<string> {
  const name = ref_singleWord(args, 'age_predict', 'Michael');
  const data = (await ref_fetchJson(
    `https://api.agify.io/?name=${encodeURIComponent(name)}`,
    'Agify',
  )) as { name?: string; age?: number | null; count?: number };
  if (typeof data.age !== 'number') return `Agify has no age data for the name "${name}".`;
  return `Predicted age for "${name}": ${data.age} years old${typeof data.count === 'number' ? ` (based on ${ref_formatInt(data.count)} records)` : ''}.`;
}

async function ref_runGenderPredict(args: string): Promise<string> {
  const name = ref_singleWord(args, 'gender_predict', 'Michael');
  const data = (await ref_fetchJson(
    `https://api.genderize.io/?name=${encodeURIComponent(name)}`,
    'Genderize',
  )) as { name?: string; gender?: string | null; probability?: number; count?: number };
  if (!data.gender) return `Genderize has no gender data for the name "${name}".`;
  const pct = typeof data.probability === 'number' ? ` (${Math.round(data.probability * 100)}% probability)` : '';
  return `Predicted gender for "${name}": ${data.gender}${pct}${typeof data.count === 'number' ? `, based on ${ref_formatInt(data.count)} records` : ''}.`;
}

async function ref_runNationalityPredict(args: string): Promise<string> {
  const name = ref_singleWord(args, 'nationality_predict', 'Michael');
  const data = (await ref_fetchJson(
    `https://api.nationalize.io/?name=${encodeURIComponent(name)}`,
    'Nationalize',
  )) as { name?: string; country?: { country_id?: string; probability?: number }[] };
  const countries = (data.country ?? []).filter(
    (c) => c.country_id && typeof c.probability === 'number',
  );
  if (countries.length === 0) return `Nationalize has no nationality data for the name "${name}".`;
  const lines: string[] = [`Predicted nationalities for "${name}":`];
  countries.slice(0, 3).forEach((c, i) => {
    lines.push(`${i + 1}. ${c.country_id} — ${((c.probability ?? 0) * 100).toFixed(1)}%`);
  });
  return lines.join('\n');
}

async function ref_runRandomUser(_args: string): Promise<string> {
  const data = (await ref_fetchJson('https://randomuser.me/api/?results=1', 'Random User')) as {
    results?: {
      name?: { first?: string; last?: string };
      email?: string;
      dob?: { age?: number };
      location?: { country?: string };
    }[];
  };
  const person = (data.results ?? [])[0];
  if (!person) return 'Could not fetch a random user right now.';
  const fullName = [person.name?.first, person.name?.last].filter(Boolean).join(' ');
  const lines: string[] = [];
  if (fullName) lines.push(`Name: ${fullName}.`);
  if (person.email) lines.push(`Email: ${person.email}.`);
  if (person.location?.country) lines.push(`Country: ${person.location.country}.`);
  if (typeof person.dob?.age === 'number') lines.push(`Age: ${person.dob.age}.`);
  return lines.length ? lines.join('\n') : 'Could not fetch a random user right now.';
}

async function ref_runCryptoPrice(args: string): Promise<string> {
  const id = args.trim().toLowerCase();
  if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    throw new Error('crypto_price needs a CoinGecko coin id, e.g. "bitcoin"');
  }
  const data = (await ref_fetchJson(
    `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=usd`,
    'CoinGecko',
  )) as Record<string, { usd?: number }>;
  const price = data[id]?.usd;
  if (typeof price !== 'number') {
    return `No USD price found for coin "${id}". Check the CoinGecko coin id, e.g. "bitcoin".`;
  }
  return `${id}: $${price.toLocaleString('en-US', { maximumFractionDigits: 8 })} USD.`;
}

async function ref_runEarthquakes(_args: string): Promise<string> {
  const data = (await ref_fetchJson(
    'https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&limit=5&orderby=time',
    'USGS',
  )) as {
    features?: { properties?: { mag?: number | null; place?: string; time?: number } }[];
  };
  const feats = (data.features ?? []).filter((f) => f.properties?.place);
  if (feats.length === 0) return 'No recent earthquakes reported.';
  const lines: string[] = ['Most recent earthquakes:'];
  feats.slice(0, 5).forEach((f, i) => {
    const p = f.properties ?? {};
    const mag = typeof p.mag === 'number' ? `M${p.mag}` : 'unknown magnitude';
    const when =
      typeof p.time === 'number'
        ? ` — ${new Date(p.time).toISOString().slice(0, 16).replace('T', ' ')} UTC`
        : '';
    lines.push(`${i + 1}. ${mag} — ${p.place}${when}.`);
  });
  return lines.join('\n').slice(0, 2000);
}

async function ref_runAirQuality(args: string): Promise<string> {
  const { lat, lng } = ref_parseLatLng(args, 'air_quality', '39.74,-104.99');
  const data = (await ref_fetchJson(
    `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lng}&current=pm2_5,pm10,us_aqi`,
    'Open-Meteo Air Quality',
  )) as { current?: { pm2_5?: number; pm10?: number; us_aqi?: number; time?: string } };
  const cur = data.current ?? {};
  if (typeof cur.pm2_5 !== 'number' && typeof cur.us_aqi !== 'number') {
    return `Could not get air quality for ${lat},${lng}.`;
  }
  const lines = [`Air quality at ${lat}, ${lng}${cur.time ? ` (${cur.time})` : ''}:`];
  if (typeof cur.pm2_5 === 'number') lines.push(`PM2.5: ${cur.pm2_5} µg/m³.`);
  if (typeof cur.pm10 === 'number') lines.push(`PM10: ${cur.pm10} µg/m³.`);
  if (typeof cur.us_aqi === 'number') lines.push(`US AQI: ${cur.us_aqi}.`);
  return lines.join('\n');
}

async function ref_runGeocode(args: string): Promise<string> {
  const place = args.trim();
  if (!place) throw new Error('geocode needs a place name, e.g. "Denver"');
  const data = (await ref_fetchJson(
    `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(place)}&limit=1`,
    'Nominatim',
  )) as { display_name?: string; lat?: string; lon?: string }[];
  const hit = Array.isArray(data) ? data[0] : undefined;
  if (!hit?.display_name) return `Could not find a place called "${place}".`;
  return `${hit.display_name}\nLatitude: ${hit.lat}, longitude: ${hit.lon}.`;
}

async function ref_runReverseGeocode(args: string): Promise<string> {
  const { lat, lng } = ref_parseLatLng(args, 'reverse_geocode', '39.74,-104.99');
  const data = (await ref_fetchJson(
    `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}`,
    'Nominatim',
  )) as { display_name?: string };
  if (!data.display_name) return `No address found for ${lat},${lng}.`;
  return `${data.display_name}\nLatitude: ${lat}, longitude: ${lng}.`;
}

async function ref_runElevation(args: string): Promise<string> {
  const { lat, lng } = ref_parseLatLng(args, 'elevation', '39.74,-104.99');
  const data = (await ref_fetchJson(
    `https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lng}`,
    'Open-Meteo Elevation',
  )) as { elevation?: number[] };
  const value = Array.isArray(data.elevation) ? data.elevation[0] : undefined;
  if (typeof value !== 'number') return `Could not get the elevation for ${lat},${lng}.`;
  return `Elevation at ${lat}, ${lng}: ${ref_formatInt(Math.round(value))} m.`;
}

async function ref_runDogFact(_args: string): Promise<string> {
  const data = (await ref_fetchJson('https://dogapi.dog/api/v2/facts', 'Dog API')) as {
    data?: { attributes?: { body?: string } }[];
  };
  const fact = Array.isArray(data.data) ? data.data[0]?.attributes?.body : undefined;
  if (!fact) return 'Could not fetch a dog fact right now.';
  return fact;
}

async function ref_runPoetry(_args: string): Promise<string> {
  const data = (await ref_fetchJson('https://poetrydb.org/random/1', 'PoetryDB')) as {
    title?: string;
    author?: string;
    lines?: string[];
  }[];
  const poem = Array.isArray(data) ? data[0] : undefined;
  if (!poem?.title || !Array.isArray(poem.lines)) return 'Could not fetch a poem right now.';
  const lines: string[] = [`"${poem.title}" — ${poem.author ?? 'Unknown author'}`];
  lines.push(...poem.lines.slice(0, 14));
  return lines.join('\n').slice(0, 2000);
}

async function ref_runUselessFact(_args: string): Promise<string> {
  const data = (await ref_fetchJson(
    'https://uselessfacts.jsph.pl/api/v2/facts/random',
    'Useless Facts',
  )) as { text?: string };
  if (!data.text) return 'Could not fetch a fact right now.';
  return data.text;
}

registerTool({
  name: 'dictionary',
  label: 'Dictionary',
  description: 'Look up definitions for an English word.',
  usage: 'a word, e.g. "serendipity"',
  run: ref_runDictionary,
});

registerTool({
  name: 'word_related',
  label: 'Related Words',
  description: 'Find synonyms and related words for a word.',
  usage: 'a word, e.g. "happy"',
  run: ref_runWordRelated,
});

registerTool({
  name: 'countries',
  label: 'Countries',
  description: 'Capital, region, income level and population for a country.',
  usage: 'a country name, e.g. "France"',
  run: ref_runCountries,
});

registerTool({
  name: 'exchange_rates',
  label: 'Exchange Rates',
  description: 'Current exchange rates for a currency against major currencies.',
  usage: 'a currency code, e.g. "USD"',
  run: ref_runExchangeRates,
});

registerTool({
  name: 'currency_convert',
  label: 'Currency Converter',
  description: 'Convert an amount from one currency to another.',
  usage: 'an amount and two codes, e.g. "100 USD to EUR"',
  run: ref_runCurrencyConvert,
});

registerTool({
  name: 'holidays',
  label: 'Public Holidays',
  description: "List a country's public holidays for a year.",
  usage: 'a year and a country code, e.g. "2026 US"',
  run: ref_runHolidays,
});

registerTool({
  name: 'world_time',
  label: 'World Time',
  description: 'Current local time, UTC offset and day of year for a timezone.',
  usage: 'a timezone, e.g. "America/Denver"',
  run: ref_runWorldTime,
});

registerTool({
  name: 'sunrise_sunset',
  label: 'Sunrise & Sunset',
  description: 'Sunrise, sunset, solar noon and day length for coordinates.',
  usage: 'latitude and longitude, e.g. "39.74,-104.99"',
  run: ref_runSunriseSunset,
});

registerTool({
  name: 'iss_location',
  label: 'ISS Location',
  description: 'Where the International Space Station is right now.',
  usage: 'no arguments needed',
  run: ref_runIssLocation,
});

registerTool({
  name: 'hacker_news',
  label: 'Hacker News',
  description: 'Search Hacker News stories by keyword.',
  usage: 'a search query, e.g. "rust"',
  run: ref_runHackerNews,
});

registerTool({
  name: 'github_repo',
  label: 'GitHub Repos',
  description: 'Search GitHub repositories by keyword, most starred first.',
  usage: 'a search query, e.g. "machine learning"',
  run: ref_runGithubRepo,
});

registerTool({
  name: 'github_user',
  label: 'GitHub User',
  description: 'Look up a GitHub user profile.',
  usage: 'a GitHub username, e.g. "torvalds"',
  run: ref_runGithubUser,
});

registerTool({
  name: 'crossref',
  label: 'Crossref Papers',
  description: 'Search scholarly works by keyword.',
  usage: 'a search query, e.g. "memory consolidation"',
  run: ref_runCrossref,
});

registerTool({
  name: 'open_library',
  label: 'Open Library',
  description: 'Search books by title, author or keyword.',
  usage: 'a search query, e.g. "Dune"',
  run: ref_runOpenLibrary,
});

registerTool({
  name: 'quotes',
  label: 'Quotes',
  description: 'Get a random inspirational quote.',
  usage: 'no arguments needed',
  run: ref_runQuotes,
});

registerTool({
  name: 'trivia',
  label: 'Trivia',
  description: 'Get a random multiple-choice trivia question with its answer.',
  usage: 'no arguments needed',
  run: ref_runTrivia,
});

registerTool({
  name: 'chuck_norris_joke',
  label: 'Chuck Norris Joke',
  description: 'Get a random Chuck Norris joke.',
  usage: 'no arguments needed',
  run: ref_runChuckNorrisJoke,
});

registerTool({
  name: 'advice',
  label: 'Advice',
  description: 'Get a random piece of life advice.',
  usage: 'no arguments needed',
  run: ref_runAdvice,
});

registerTool({
  name: 'cat_fact',
  label: 'Cat Fact',
  description: 'Get a random fact about cats.',
  usage: 'no arguments needed',
  run: ref_runCatFact,
});

registerTool({
  name: 'bored',
  label: 'Bored?',
  description: 'Get a random activity idea for when you are bored.',
  usage: 'no arguments needed',
  run: ref_runBored,
});

registerTool({
  name: 'age_predict',
  label: 'Age Predictor',
  description: 'Predict an age from a first name.',
  usage: 'a first name, e.g. "Michael"',
  run: ref_runAgePredict,
});

registerTool({
  name: 'gender_predict',
  label: 'Gender Predictor',
  description: 'Predict a gender from a first name.',
  usage: 'a first name, e.g. "Michael"',
  run: ref_runGenderPredict,
});

registerTool({
  name: 'nationality_predict',
  label: 'Nationality Predictor',
  description: 'Predict likely nationalities from a first name.',
  usage: 'a first name, e.g. "Michael"',
  run: ref_runNationalityPredict,
});

registerTool({
  name: 'random_user',
  label: 'Random User',
  description: 'Get a random person with name, email, country and age.',
  usage: 'no arguments needed',
  run: ref_runRandomUser,
});

registerTool({
  name: 'crypto_price',
  label: 'Crypto Price',
  description: 'Current USD price for a cryptocurrency.',
  usage: 'a CoinGecko coin id, e.g. "bitcoin"',
  run: ref_runCryptoPrice,
});

registerTool({
  name: 'earthquakes',
  label: 'Earthquakes',
  description: 'The most recent earthquakes worldwide.',
  usage: 'no arguments needed',
  run: ref_runEarthquakes,
});

registerTool({
  name: 'air_quality',
  label: 'Air Quality',
  description: 'Current PM2.5, PM10 and US AQI for coordinates.',
  usage: 'latitude and longitude, e.g. "39.74,-104.99"',
  run: ref_runAirQuality,
});

registerTool({
  name: 'geocode',
  label: 'Geocode',
  description: 'Find the coordinates of a place name.',
  usage: 'a place name, e.g. "Denver"',
  run: ref_runGeocode,
});

registerTool({
  name: 'reverse_geocode',
  label: 'Reverse Geocode',
  description: 'Find the address for a pair of coordinates.',
  usage: 'latitude and longitude, e.g. "39.74,-104.99"',
  run: ref_runReverseGeocode,
});

registerTool({
  name: 'elevation',
  label: 'Elevation',
  description: 'Ground elevation in metres for coordinates.',
  usage: 'latitude and longitude, e.g. "39.74,-104.99"',
  run: ref_runElevation,
});

registerTool({
  name: 'dog_fact',
  label: 'Dog Fact',
  description: 'Get a random fact about dogs.',
  usage: 'no arguments needed',
  run: ref_runDogFact,
});

registerTool({
  name: 'poetry',
  label: 'Poetry',
  description: 'Get a random poem with its title and author.',
  usage: 'no arguments needed',
  run: ref_runPoetry,
});

registerTool({
  name: 'useless_fact',
  label: 'Useless Fact',
  description: 'Get a random useless fact.',
  usage: 'no arguments needed',
  run: ref_runUselessFact,
});
/* ---------------------------------------------------------------------------
 * Text tools — local computation, no network. Word/character counts, case
 * conversion, encoding, line wrangling, and small random generators.
 * ------------------------------------------------------------------------- */

/** Cap long echoed output the way the Wikipedia tool caps its extract. */
function txt_cap(text: string, limit = 2000): string {
  return text.length > limit ? `${text.slice(0, limit)}\n… (output truncated)` : text;
}

function txt_requireText(args: string, tool: string, example: string): string {
  const text = args.trim();
  if (!text) throw new Error(`${tool} needs text, e.g. ${example}`);
  return text;
}

/** Word count: split on any run of whitespace. */
function txt_countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

/** Split args on commas into trimmed, non-empty items. */
function txt_splitItems(args: string, tool: string, example: string): string[] {
  const items = args
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (!items.length) throw new Error(`${tool} needs a comma-separated list, e.g. ${example}`);
  return items;
}

/**
 * Random bytes from crypto.getRandomValues when the environment provides it
 * (browsers and Node 19+). Falls back to Math.random only when crypto is
 * unavailable — weaker randomness, so crypto is preferred whenever present.
 */
function txt_randomBytes(count: number): Uint8Array {
  const out = new Uint8Array(count);
  const maybeCrypto = (
    globalThis as unknown as {
      crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array };
    }
  ).crypto;
  if (maybeCrypto && typeof maybeCrypto.getRandomValues === 'function') {
    maybeCrypto.getRandomValues(out);
    return out;
  }
  for (let i = 0; i < count; i++) out[i] = Math.floor(Math.random() * 256);
  return out;
}

/** A random integer in [0, max) from four random bytes. */
function txt_randomInt(max: number): number {
  const b = txt_randomBytes(4);
  const n = (b[0] * 2 ** 24 + b[1] * 2 ** 16 + b[2] * 2 ** 8 + b[3]) >>> 0;
  return n % max;
}

/** In-place Fisher-Yates shuffle driven by txt_randomInt. */
function txt_shuffleInPlace<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = txt_randomInt(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

/* --- Base64: small pure-JS lookup-table implementation (no btoa, no Buffer),
 * so it works identically in browsers and in Node. Handles full UTF-8 via
 * TextEncoder / TextDecoder, which exist in both. --- */

const txt_B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function txt_base64EncodeText(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += txt_B64_ALPHABET[b0 >> 2];
    out += txt_B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? txt_B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? txt_B64_ALPHABET[b2 & 0x3f] : '=';
  }
  return out;
}

function txt_base64DecodeText(input: string): string {
  const clean = input.replace(/\s+/g, '');
  const example = 'e.g. "aGVsbG8gd29ybGQ="';
  if (!clean) throw new Error(`base64_decode needs base64 text, ${example}`);
  if (clean.length % 4 !== 0) {
    throw new Error(`base64_decode got invalid base64: length must be a multiple of 4, ${example}`);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.slice(0, -2).includes('=')) {
    throw new Error(`base64_decode got invalid base64 characters, ${example}`);
  }
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const n0 = txt_B64_ALPHABET.indexOf(clean[i]);
    const n1 = txt_B64_ALPHABET.indexOf(clean[i + 1]);
    const n2 = clean[i + 2] === '=' ? 0 : txt_B64_ALPHABET.indexOf(clean[i + 2]);
    const n3 = clean[i + 3] === '=' ? 0 : txt_B64_ALPHABET.indexOf(clean[i + 3]);
    bytes.push((n0 << 2) | (n1 >> 4));
    if (clean[i + 2] !== '=') bytes.push(((n1 & 0x0f) << 4) | (n2 >> 2));
    if (clean[i + 3] !== '=') bytes.push(((n2 & 0x03) << 6) | n3);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Title case: first letter of every word uppercased, the rest lowercased. */
function txt_toTitleCase(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/** Sentence case: lowercase everything, then capitalize each sentence start. */
function txt_toSentenceCase(text: string): string {
  const lowered = text.toLowerCase();
  return lowered.replace(/(^\s*[a-z]|[.!?]\s+[a-z])/g, (match) => match.toUpperCase());
}

const txt_LOREM_PARAGRAPHS: string[] = [
  'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.',
  'Sed ut perspiciatis unde omnis iste natus error sit voluptatem accusantium doloremque laudantium, totam rem aperiam, eaque ipsa quae ab illo inventore veritatis et quasi architecto beatae vitae dicta sunt explicabo. Nemo enim ipsam voluptatem quia voluptas sit aspernatur aut odit aut fugit, sed quia consequuntur magni dolores eos qui ratione voluptatem sequi nesciunt. Neque porro quisquam est, qui dolorem ipsum quia dolor sit amet, consectetur, adipisci velit, sed quia non numquam eius modi tempora incidunt ut labore et dolore magnam aliquam quaerat voluptatem. Ut enim ad minima veniam, quis nostrum exercitationem ullam corporis suscipit laboriosam, nisi ut aliquid ex ea commodi consequatur? Quis autem vel eum iure reprehenderit qui in ea voluptate velit esse quam nihil molestiae consequatur, vel illum qui dolorem eum fugiat quo voluptas nulla pariatur?',
  'At vero eos et accusamus et iusto odio dignissimos ducimus qui blanditiis praesentium voluptatum deleniti atque corrupti quos dolores et quas molestias excepturi sint occaecati cupiditate non provident, similique sunt in culpa qui officia deserunt mollitia animi, id est laborum et dolorum fuga. Et harum quidem rerum facilis est et expedita distinctio. Nam libero tempore, cum soluta nobis est eligendi optio cumque nihil impedit quo minus id quod maxime placeat facere possimus, omnis voluptas assumenda est, omnis dolor repellendus. Temporibus autem quibusdam et aut officiis debitis aut rerum necessitatibus saepe eveniet ut et voluptates repudiandae sint et molestiae non recusandae. Itaque earum rerum hic tenetur a sapiente delectus, ut aut reiciendis voluptatibus maiores alias consequatur aut perferendis doloribus asperiores repellat.',
  'Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum. Sed ut perspiciatis unde omnis iste natus error sit voluptatem accusantium doloremque laudantium, totam rem aperiam, eaque ipsa quae ab illo inventore veritatis et quasi architecto beatae vitae dicta sunt explicabo. Nemo enim ipsam voluptatem quia voluptas sit aspernatur aut odit aut fugit, sed quia consequuntur magni dolores eos qui ratione voluptatem sequi nesciunt.',
];

const txt_PASSWORD_LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const txt_PASSWORD_DIGITS = '0123456789';
const txt_PASSWORD_SYMBOLS = '!@#$%^&*+-=[]{};:,.<>?';

function txt_pickFrom(chars: string): string {
  return chars[txt_randomInt(chars.length)];
}

async function runWordCount(args: string): Promise<string> {
  const text = txt_requireText(args, 'word_count', '"The quick brown fox"');
  const words = txt_countWords(text);
  const lines = text.split('\n').length;
  return `${words} word${words === 1 ? '' : 's'}, ${text.length} characters, ${lines} line${lines === 1 ? '' : 's'}.`;
}

async function runCharCount(args: string): Promise<string> {
  const text = txt_requireText(args, 'char_count', '"hello world"');
  const withoutSpaces = text.replace(/\s+/g, '').length;
  return `${text.length} characters with spaces, ${withoutSpaces} characters without spaces.`;
}

async function runCaseConvert(args: string): Promise<string> {
  const raw = args.trim();
  const match = raw.match(/^([A-Za-z]+)\s*:\s*([\s\S]+)$/);
  if (!match) {
    throw new Error(
      'case_convert needs a mode and text, e.g. "upper: hello world" (modes: upper, lower, title, sentence)',
    );
  }
  const mode = match[1].toLowerCase();
  const text = match[2].trim();
  if (!text) throw new Error('case_convert needs text after the mode, e.g. "upper: hello world"');
  switch (mode) {
    case 'upper':
      return txt_cap(text.toUpperCase());
    case 'lower':
      return txt_cap(text.toLowerCase());
    case 'title':
      return txt_cap(txt_toTitleCase(text));
    case 'sentence':
      return txt_cap(txt_toSentenceCase(text));
    default:
      throw new Error(
        `case_convert got unknown mode "${mode}" — use upper, lower, title, or sentence, e.g. "title: hello world"`,
      );
  }
}

async function runSlugify(args: string): Promise<string> {
  const text = txt_requireText(args, 'slugify', '"Hello, World! How are you?"');
  const slug = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) {
    throw new Error('slugify needs text with letters or numbers, e.g. "Hello, World!"');
  }
  return slug;
}

async function runReverseText(args: string): Promise<string> {
  const text = txt_requireText(args, 'reverse_text', '"hello"');
  return txt_cap([...text].reverse().join(''));
}

async function runBase64Encode(args: string): Promise<string> {
  const text = txt_requireText(args, 'base64_encode', '"hello world"');
  return txt_cap(txt_base64EncodeText(text));
}

async function runBase64Decode(args: string): Promise<string> {
  const text = txt_requireText(args, 'base64_decode', '"aGVsbG8gd29ybGQ="');
  return txt_cap(txt_base64DecodeText(text));
}

async function runUrlEncode(args: string): Promise<string> {
  const text = txt_requireText(args, 'url_encode', '"hello world & friends"');
  return txt_cap(encodeURIComponent(text));
}

async function runUrlDecode(args: string): Promise<string> {
  const text = txt_requireText(args, 'url_decode', '"hello%20world%20%26%20friends"');
  try {
    return txt_cap(decodeURIComponent(text));
  } catch {
    throw new Error('url_decode got malformed encoded text, e.g. "hello%20world"');
  }
}

async function runRot13(args: string): Promise<string> {
  const text = txt_requireText(args, 'rot13', '"hello world"');
  const converted = text.replace(/[A-Za-z]/g, (ch) => {
    const base = ch <= 'Z' ? 65 : 97;
    return String.fromCharCode(((ch.charCodeAt(0) - base + 13) % 26) + base);
  });
  return txt_cap(converted);
}

async function runSortLines(args: string): Promise<string> {
  const text = txt_requireText(args, 'sort_lines', '"banana\\napple\\ncherry"');
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (!lines.length) throw new Error('sort_lines needs at least one non-empty line, e.g. "banana\\napple"');
  return txt_cap([...lines].sort((a, b) => a.localeCompare(b)).join('\n'));
}

async function runDedupeLines(args: string): Promise<string> {
  const text = txt_requireText(args, 'dedupe_lines', '"apple\\nbanana\\napple"');
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    kept.push(trimmed);
  }
  if (!kept.length) throw new Error('dedupe_lines needs at least one non-empty line, e.g. "apple\\nbanana\\napple"');
  return txt_cap(kept.join('\n'));
}

async function runReadingTime(args: string): Promise<string> {
  const text = txt_requireText(args, 'reading_time', '"The quick brown fox jumps over the lazy dog."');
  const words = txt_countWords(text);
  const minutes = words / 200;
  const shown = minutes < 1 ? 'less than 1 minute' : `about ${minutes.toFixed(1)} minute${minutes < 1.5 ? '' : 's'}`;
  return `${words} word${words === 1 ? '' : 's'} — ${shown} to read (at 200 words per minute).`;
}

async function runLoremIpsum(args: string): Promise<string> {
  const raw = args.trim();
  const count = raw === '' ? 1 : Number(raw);
  if (!Number.isInteger(count) || count < 1 || count > 10) {
    throw new Error('lorem_ipsum needs a paragraph count from 1 to 10, e.g. "2"');
  }
  const paragraphs: string[] = [];
  for (let i = 0; i < count; i++) {
    paragraphs.push(txt_LOREM_PARAGRAPHS[i % txt_LOREM_PARAGRAPHS.length]);
  }
  return txt_cap(paragraphs.join('\n\n'));
}

async function runRandomPassword(args: string): Promise<string> {
  const raw = args.trim();
  const length = raw === '' ? 16 : Number(raw);
  if (!Number.isInteger(length) || length < 4 || length > 128) {
    throw new Error('random_password needs a length from 4 to 128, e.g. "16"');
  }
  const all = txt_PASSWORD_LETTERS + txt_PASSWORD_DIGITS + txt_PASSWORD_SYMBOLS;
  const chars: string[] = [
    txt_pickFrom(txt_PASSWORD_LETTERS),
    txt_pickFrom(txt_PASSWORD_DIGITS),
    txt_pickFrom(txt_PASSWORD_SYMBOLS),
  ];
  for (let i = chars.length; i < length; i++) chars.push(txt_pickFrom(all));
  return txt_shuffleInPlace(chars).join('');
}

async function runUuidGenerate(_args: string): Promise<string> {
  const bytes = txt_randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10xx
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function runRandomChoice(args: string): Promise<string> {
  const options = txt_splitItems(args, 'random_choice', '"pizza, tacos, sushi"');
  return options[txt_randomInt(options.length)];
}

async function runShuffleList(args: string): Promise<string> {
  const items = txt_splitItems(args, 'shuffle_list', '"red, green, blue"');
  if (items.length < 2) {
    throw new Error('shuffle_list needs at least two items, e.g. "red, green, blue"');
  }
  return txt_shuffleInPlace([...items]).join(', ');
}

registerTool({
  name: 'word_count',
  label: 'Word Count',
  description: 'Count the words, characters, and lines in a piece of text.',
  usage: 'text, e.g. "The quick brown fox"',
  run: runWordCount,
});

registerTool({
  name: 'char_count',
  label: 'Character Count',
  description: 'Count characters with and without spaces.',
  usage: 'text, e.g. "hello world"',
  run: runCharCount,
});

registerTool({
  name: 'case_convert',
  label: 'Case Convert',
  description: 'Convert text to upper, lower, title, or sentence case.',
  usage: 'a mode and text, e.g. "upper: hello world"',
  run: runCaseConvert,
});

registerTool({
  name: 'slugify',
  label: 'Slugify',
  description: 'Turn text into a URL-friendly slug (lowercase, hyphens).',
  usage: 'text, e.g. "Hello, World! How are you?"',
  run: runSlugify,
});

registerTool({
  name: 'reverse_text',
  label: 'Reverse Text',
  description: 'Reverse a piece of text character by character.',
  usage: 'text, e.g. "hello"',
  run: runReverseText,
});

registerTool({
  name: 'base64_encode',
  label: 'Base64 Encode',
  description: 'Encode text as base64.',
  usage: 'text, e.g. "hello world"',
  run: runBase64Encode,
});

registerTool({
  name: 'base64_decode',
  label: 'Base64 Decode',
  description: 'Decode base64 text back to plain text.',
  usage: 'base64 text, e.g. "aGVsbG8gd29ybGQ="',
  run: runBase64Decode,
});

registerTool({
  name: 'url_encode',
  label: 'URL Encode',
  description: 'Percent-encode text for use in a URL.',
  usage: 'text, e.g. "hello world & friends"',
  run: runUrlEncode,
});

registerTool({
  name: 'url_decode',
  label: 'URL Decode',
  description: 'Decode percent-encoded URL text back to plain text.',
  usage: 'encoded text, e.g. "hello%20world%20%26%20friends"',
  run: runUrlDecode,
});

registerTool({
  name: 'rot13',
  label: 'ROT13',
  description: 'Apply the ROT13 letter rotation to text.',
  usage: 'text, e.g. "hello world"',
  run: runRot13,
});

registerTool({
  name: 'sort_lines',
  label: 'Sort Lines',
  description: 'Sort the lines of a multi-line text alphabetically.',
  usage: 'multi-line text, e.g. "banana\\napple\\ncherry"',
  run: runSortLines,
});

registerTool({
  name: 'dedupe_lines',
  label: 'Dedupe Lines',
  description: 'Remove duplicate lines, keeping the first occurrence and order.',
  usage: 'multi-line text, e.g. "apple\\nbanana\\napple"',
  run: runDedupeLines,
});

registerTool({
  name: 'reading_time',
  label: 'Reading Time',
  description: 'Estimate how long a text takes to read at 200 words per minute.',
  usage: 'text, e.g. "The quick brown fox jumps over the lazy dog."',
  run: runReadingTime,
});

registerTool({
  name: 'lorem_ipsum',
  label: 'Lorem Ipsum',
  description: 'Generate paragraphs of classic lorem ipsum text.',
  usage: 'a paragraph count, e.g. "2"',
  run: runLoremIpsum,
});

registerTool({
  name: 'random_password',
  label: 'Random Password',
  description: 'Generate a random password from letters, digits, and symbols.',
  usage: 'a length from 4 to 128, e.g. "16" (defaults to 16)',
  run: runRandomPassword,
});

registerTool({
  name: 'uuid_generate',
  label: 'Generate UUID',
  description: 'Generate a random version 4 UUID.',
  usage: 'no arguments needed',
  run: runUuidGenerate,
});

registerTool({
  name: 'random_choice',
  label: 'Random Choice',
  description: 'Pick one option at random from a comma-separated list.',
  usage: 'comma-separated options, e.g. "pizza, tacos, sushi"',
  run: runRandomChoice,
});

registerTool({
  name: 'shuffle_list',
  label: 'Shuffle List',
  description: 'Shuffle a comma-separated list into a random order.',
  usage: 'comma-separated items, e.g. "red, green, blue"',
  run: runShuffleList,
});
/* ---------------------------------------------------------------------------
 * Math + conversions — local computation, no network.
 * Percentages, money math, unit conversion, number theory and statistics,
 * all computed with real formulas. No eval(), no dependencies.
 * ------------------------------------------------------------------------- */

/** Format a number: integers as-is, otherwise rounded to 10 decimal places. */
function math_fmt(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 1e10) / 1e10);
}

/** Format a number rounded to 6 decimal places, trailing zeros dropped. */
function math_fmt6(n: number): string {
  return String(Math.round(n * 1e6) / 1e6);
}

/** Format a number as US dollars with two decimals. */
function math_money(n: number): string {
  return (
    '$' +
    n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  );
}

/** Parse a numeric token, throwing a helpful error when it is not a number. */
function math_num(token: string, tool: string, what: string): number {
  const n = Number(token);
  if (token === '' || !Number.isFinite(n)) {
    throw new Error(`${tool} needs a number for ${what}, e.g. "${token}" is not a number`);
  }
  return n;
}

/** Split args on whitespace and require exactly the given count of parts. */
function math_parts(args: string, tool: string, expected: number, example: string): string[] {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== expected) {
    throw new Error(`${tool} expects ${expected} value(s), e.g. "${example}"`);
  }
  return parts;
}

const MATH_PERCENT_OF = /^(\S+)%\s+of\s+(\S+)$/i;
const MATH_PERCENT_AS = /^(\S+)\s+of\s+(\S+)\s+as\s+percent$/i;

async function math_runPercentage(args: string): Promise<string> {
  const text = args.trim();
  let m = MATH_PERCENT_OF.exec(text);
  if (m) {
    const pct = math_num(m[1], 'percentage', 'the percent');
    const base = math_num(m[2], 'percentage', 'the base value');
    return `${math_fmt(pct)}% of ${math_fmt(base)} = ${math_fmt((pct / 100) * base)}`;
  }
  m = MATH_PERCENT_AS.exec(text);
  if (m) {
    const part = math_num(m[1], 'percentage', 'the part');
    const whole = math_num(m[2], 'percentage', 'the whole');
    if (whole === 0) throw new Error('percentage cannot divide by zero: the whole must not be 0');
    return `${math_fmt(part)} of ${math_fmt(whole)} as percent = ${math_fmt((part / whole) * 100)}%`;
  }
  throw new Error(
    'percentage expects "20% of 150" or "30 of 200 as percent"',
  );
}

async function math_runTipCalculator(args: string): Promise<string> {
  const text = args.trim();
  if (!text) throw new Error('tip_calculator needs a bill and a tip percent, e.g. "60 20"');
  const parts = text.split(/\s+/);
  if (parts.length < 2 || parts.length > 3) {
    throw new Error('tip_calculator needs "bill tip-percent" or "bill tip-percent people", e.g. "60 20 3"');
  }
  const bill = math_num(parts[0], 'tip_calculator', 'the bill');
  const pct = math_num(parts[1], 'tip_calculator', 'the tip percent');
  if (bill < 0) throw new Error('tip_calculator needs a bill of 0 or more, e.g. "60 20"');
  if (pct < 0) throw new Error('tip_calculator needs a tip percent of 0 or more, e.g. "60 20"');
  let people = 1;
  if (parts.length === 3) {
    people = math_num(parts[2], 'tip_calculator', 'the number of people');
    if (!Number.isInteger(people) || people < 1) {
      throw new Error('tip_calculator needs a whole number of people of 1 or more, e.g. "60 20 3"');
    }
  }
  const tip = (bill * pct) / 100;
  const total = bill + tip;
  let out =
    `Bill ${math_money(bill)}, tip ${math_fmt(pct)}%: ` +
    `tip ${math_money(tip)}, total ${math_money(total)}`;
  if (people > 1) out += `, ${people} people: ${math_money(total / people)} each`;
  return out;
}

async function math_runLoanPayment(args: string): Promise<string> {
  const parts = math_parts(args, 'loan_payment', 3, '200000 6.5 30');
  const principal = math_num(parts[0], 'loan_payment', 'the principal');
  const annualRate = math_num(parts[1], 'loan_payment', 'the annual rate percent');
  const years = math_num(parts[2], 'loan_payment', 'the term in years');
  if (principal <= 0) throw new Error('loan_payment needs a principal above 0, e.g. "200000 6.5 30"');
  if (annualRate < 0) throw new Error('loan_payment needs an annual rate of 0 or more, e.g. "200000 6.5 30"');
  if (years <= 0) throw new Error('loan_payment needs a term above 0 years, e.g. "200000 6.5 30"');
  const n = Math.round(years * 12);
  const i = annualRate / 100 / 12;
  const monthly = i === 0 ? principal / n : (principal * i) / (1 - Math.pow(1 + i, -n));
  return (
    `Loan ${math_money(principal)} at ${math_fmt(annualRate)}% annual for ${math_fmt(years)} years: ` +
    `monthly payment ${math_money(monthly)} (${n} payments)`
  );
}

async function math_runCompoundInterest(args: string): Promise<string> {
  const parts = math_parts(args, 'compound_interest', 3, '1000 5 10');
  const principal = math_num(parts[0], 'compound_interest', 'the principal');
  const annualRate = math_num(parts[1], 'compound_interest', 'the annual rate percent');
  const years = math_num(parts[2], 'compound_interest', 'the years');
  if (principal < 0) throw new Error('compound_interest needs a principal of 0 or more, e.g. "1000 5 10"');
  if (annualRate < 0) throw new Error('compound_interest needs an annual rate of 0 or more, e.g. "1000 5 10"');
  if (years < 0) throw new Error('compound_interest needs years of 0 or more, e.g. "1000 5 10"');
  const finalAmount = principal * Math.pow(1 + annualRate / 100, years);
  const interest = finalAmount - principal;
  return (
    `${math_money(principal)} at ${math_fmt(annualRate)}% compounded annually for ${math_fmt(years)} years: ` +
    `final amount ${math_money(finalAmount)}, interest earned ${math_money(interest)}`
  );
}

async function math_runBmi(args: string): Promise<string> {
  const parts = math_parts(args, 'bmi', 2, '70 1.75');
  const kg = math_num(parts[0], 'bmi', 'the weight in kg');
  const metres = math_num(parts[1], 'bmi', 'the height in metres');
  if (kg <= 0) throw new Error('bmi needs a weight above 0 kg, e.g. "70 1.75"');
  if (metres <= 0) throw new Error('bmi needs a height above 0 metres, e.g. "70 1.75"');
  const bmi = kg / (metres * metres);
  const category =
    bmi < 18.5 ? 'underweight' : bmi < 25 ? 'normal' : bmi < 30 ? 'overweight' : 'obese';
  return `BMI ${math_fmt(Math.round(bmi * 100) / 100)} (${category}) for ${math_fmt(kg)} kg at ${math_fmt(metres)} m`;
}

/**
 * Parse "value from-unit to to-unit" and convert through a base unit.
 * `table` maps a lowercase unit to its size in base units.
 */
function math_linearConvert(
  args: string,
  tool: string,
  table: Record<string, number>,
  example: string,
): string {
  const m = /^(\S+)\s+(\S+)\s+to\s+(\S+)$/i.exec(args.trim());
  if (!m) {
    throw new Error(`${tool} expects a value, a from-unit, "to", and a to-unit, e.g. "${example}"`);
  }
  const value = math_num(m[1], tool, 'the value');
  const from = m[2].toLowerCase();
  const to = m[3].toLowerCase();
  if (!(from in table)) {
    throw new Error(
      `${tool} does not know the unit "${m[2]}"; known units are ${Object.keys(table).join(', ')}`,
    );
  }
  if (!(to in table)) {
    throw new Error(
      `${tool} does not know the unit "${m[3]}"; known units are ${Object.keys(table).join(', ')}`,
    );
  }
  const converted = (value * table[from]) / table[to];
  return `${math_fmt(value)} ${m[2]} = ${math_fmt6(converted)} ${m[3]}`;
}

const MATH_LENGTH_M: Record<string, number> = {
  mm: 0.001,
  cm: 0.01,
  m: 1,
  km: 1000,
  in: 0.0254,
  ft: 0.3048,
  yd: 0.9144,
  mi: 1609.344,
};

async function math_runUnitLength(args: string): Promise<string> {
  return math_linearConvert(args, 'unit_length', MATH_LENGTH_M, '10 km to mi');
}

const MATH_WEIGHT_G: Record<string, number> = {
  mg: 0.001,
  g: 1,
  kg: 1000,
  oz: 28.349523125,
  lb: 453.59237,
  t: 1000000,
};

async function math_runUnitWeight(args: string): Promise<string> {
  return math_linearConvert(args, 'unit_weight', MATH_WEIGHT_G, '5 kg to lb');
}

async function math_runUnitTemperature(args: string): Promise<string> {
  const m = /^(\S+)\s+(\S+)\s+to\s+(\S+)$/i.exec(args.trim());
  if (!m) {
    throw new Error('unit_temperature expects a value, a from-unit, "to", and a to-unit, e.g. "100 C to F"');
  }
  const value = math_num(m[1], 'unit_temperature', 'the temperature');
  const from = m[2].toUpperCase();
  const to = m[3].toUpperCase();
  const known = ['C', 'F', 'K'];
  if (!known.includes(from)) {
    throw new Error(`unit_temperature does not know the unit "${m[2]}"; known units are C, F, K`);
  }
  if (!known.includes(to)) {
    throw new Error(`unit_temperature does not know the unit "${m[3]}"; known units are C, F, K`);
  }
  const celsius = from === 'C' ? value : from === 'F' ? ((value - 32) * 5) / 9 : value - 273.15;
  const converted = to === 'C' ? celsius : to === 'F' ? (celsius * 9) / 5 + 32 : celsius + 273.15;
  return `${math_fmt(value)} ${m[2]} = ${math_fmt6(converted)} ${m[3]}`;
}

const MATH_VOLUME_ML: Record<string, number> = {
  ml: 1,
  l: 1000,
  gal: 3785.411784,
  qt: 946.352946,
  pt: 473.176473,
  cup: 236.5882365,
  floz: 29.5735295625,
};

async function math_runUnitVolume(args: string): Promise<string> {
  return math_linearConvert(args, 'unit_volume', MATH_VOLUME_ML, '2 l to ml');
}

const MATH_SPEED_MS: Record<string, number> = {
  mph: 0.44704,
  kmh: 1 / 3.6,
  ms: 1,
  knots: 0.514444,
};

async function math_runUnitSpeed(args: string): Promise<string> {
  return math_linearConvert(args, 'unit_speed', MATH_SPEED_MS, '60 mph to kmh');
}

const MATH_DATA_B: Record<string, number> = {
  b: 1,
  kb: 1024,
  mb: 1024 ** 2,
  gb: 1024 ** 3,
  tb: 1024 ** 4,
};

async function math_runUnitData(args: string): Promise<string> {
  return math_linearConvert(args, 'unit_data', MATH_DATA_B, '2048 MB to GB');
}

const MATH_AREA_M2: Record<string, number> = {
  m2: 1,
  ft2: 0.09290304,
  km2: 1000000,
  mi2: 2589988.110336,
  acre: 4046.8564224,
  ha: 10000,
};

async function math_runUnitArea(args: string): Promise<string> {
  return math_linearConvert(args, 'unit_area', MATH_AREA_M2, '100 m2 to ft2');
}

/** Trial division; returns the smallest divisor found, or null when prime. */
function math_smallestDivisor(n: number): number | null {
  if (n % 2 === 0) return 2;
  for (let d = 3; d * d <= n; d += 2) {
    if (n % d === 0) return d;
  }
  return null;
}

async function math_runPrimeCheck(args: string): Promise<string> {
  const text = args.trim();
  if (!/^-?\d+$/.test(text)) {
    throw new Error('prime_check needs a whole number, e.g. "97"');
  }
  const n = Number(text);
  if (n > 1e12) {
    throw new Error('prime_check only handles integers up to 1000000000000, e.g. "97"');
  }
  if (n < 2) return `${math_fmt(n)} is not prime (primes start at 2).`;
  const divisor = math_smallestDivisor(n);
  if (divisor === null) return `${math_fmt(n)} is prime.`;
  return `${math_fmt(n)} is not prime (divisible by ${divisor}).`;
}

/** Euclidean algorithm; both inputs are taken as absolute values. */
function math_gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x;
}

async function math_runGcdLcm(args: string): Promise<string> {
  const parts = math_parts(args, 'gcd_lcm', 2, '12 18');
  const a = math_num(parts[0], 'gcd_lcm', 'the first integer');
  const b = math_num(parts[1], 'gcd_lcm', 'the second integer');
  if (!Number.isInteger(a) || !Number.isInteger(b)) {
    throw new Error('gcd_lcm needs two whole numbers, e.g. "12 18"');
  }
  if (a === 0 && b === 0) {
    throw new Error('gcd_lcm needs at least one non-zero number, e.g. "12 18"');
  }
  const gcd = math_gcd(a, b);
  const lcm = Math.abs(a * b) / gcd;
  return `GCD of ${math_fmt(a)} and ${math_fmt(b)} is ${gcd}; LCM is ${math_fmt(lcm)}`;
}

async function math_runStatistics(args: string): Promise<string> {
  const text = args.trim();
  if (!text) throw new Error('statistics needs comma-separated numbers, e.g. "1, 2, 2, 3, 4"');
  const tokens = text.split(',').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) throw new Error('statistics needs comma-separated numbers, e.g. "1, 2, 2, 3, 4"');
  const values = tokens.map((t) => math_num(t, 'statistics', 'each number'));
  const count = values.length;
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((s, v) => s + v, 0);
  const mean = sum / count;
  const median =
    count % 2 === 1
      ? sorted[Math.floor(count / 2)]
      : (sorted[count / 2 - 1] + sorted[count / 2]) / 2;
  const freq = new Map<number, number>();
  for (const v of values) freq.set(v, (freq.get(v) ?? 0) + 1);
  const top = Math.max(...freq.values());
  const modes = [...freq.entries()]
    .filter(([, c]) => c === top)
    .map(([v]) => v)
    .sort((a, b) => a - b);
  const modeText = top === 1 ? 'none' : modes.map(math_fmt).join(', ');
  return (
    `count ${count}, mean ${math_fmt(mean)}, median ${math_fmt(median)}, ` +
    `mode ${modeText}, min ${math_fmt(sorted[0])}, max ${math_fmt(sorted[count - 1])}`
  );
}

const MATH_ROMAN_TABLE: [number, string][] = [
  [1000, 'M'],
  [900, 'CM'],
  [500, 'D'],
  [400, 'CD'],
  [100, 'C'],
  [90, 'XC'],
  [50, 'L'],
  [40, 'XL'],
  [10, 'X'],
  [9, 'IX'],
  [5, 'V'],
  [4, 'IV'],
  [1, 'I'],
];

function math_toRoman(n: number): string {
  let out = '';
  let rest = n;
  for (const [value, symbol] of MATH_ROMAN_TABLE) {
    while (rest >= value) {
      out += symbol;
      rest -= value;
    }
  }
  return out;
}

function math_fromRoman(s: string): number {
  const values: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const cur = values[s[i]];
    const next = values[s[i + 1]] ?? 0;
    total += cur < next ? -cur : cur;
  }
  return total;
}

async function math_runRomanNumerals(args: string): Promise<string> {
  const text = args.trim();
  if (!text) throw new Error('roman_numerals needs a number or a Roman numeral, e.g. "42" or "XLII"');
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    if (n < 1 || n > 3999) {
      throw new Error('roman_numerals only converts numbers from 1 to 3999, e.g. "42"');
    }
    return `${n} = ${math_toRoman(n)}`;
  }
  if (/^[IVXLCDM]+$/i.test(text)) {
    const upper = text.toUpperCase();
    const n = math_fromRoman(upper);
    if (n < 1 || n > 3999 || math_toRoman(n) !== upper) {
      throw new Error(`roman_numerals does not recognise "${text}" as a valid Roman numeral, e.g. "XLII"`);
    }
    return `${upper} = ${n}`;
  }
  throw new Error('roman_numerals needs a number from 1 to 3999 or a Roman numeral, e.g. "42" or "XLII"');
}

registerTool({
  name: 'percentage',
  label: 'Percentage',
  description: 'Work out a percentage of a number, or a number as a percentage of another.',
  usage: '"20% of 150" or "30 of 200 as percent"',
  run: math_runPercentage,
});

registerTool({
  name: 'tip_calculator',
  label: 'Tip calculator',
  description: 'Work out the tip and total for a bill, optionally split between people.',
  usage: '"60 20" (bill + tip percent) or "60 20 3" (bill + percent + people)',
  run: math_runTipCalculator,
});

registerTool({
  name: 'loan_payment',
  label: 'Loan payment',
  description: 'Monthly payment for a loan from principal, annual rate, and term in years.',
  usage: '"200000 6.5 30" (principal, annual rate %, years)',
  run: math_runLoanPayment,
});

registerTool({
  name: 'compound_interest',
  label: 'Compound interest',
  description: 'Final amount and interest earned with annual compounding.',
  usage: '"1000 5 10" (principal, annual rate %, years)',
  run: math_runCompoundInterest,
});

registerTool({
  name: 'bmi',
  label: 'BMI',
  description: 'Body mass index and category from weight in kg and height in metres.',
  usage: '"70 1.75" (kg, metres)',
  run: math_runBmi,
});

registerTool({
  name: 'unit_length',
  label: 'Length converter',
  description: 'Convert a length between mm, cm, m, km, in, ft, yd, and mi.',
  usage: '"10 km to mi"',
  run: math_runUnitLength,
});

registerTool({
  name: 'unit_weight',
  label: 'Weight converter',
  description: 'Convert a weight between mg, g, kg, oz, lb, and t.',
  usage: '"5 kg to lb"',
  run: math_runUnitWeight,
});

registerTool({
  name: 'unit_temperature',
  label: 'Temperature converter',
  description: 'Convert a temperature between Celsius, Fahrenheit, and Kelvin.',
  usage: '"100 C to F"',
  run: math_runUnitTemperature,
});

registerTool({
  name: 'unit_volume',
  label: 'Volume converter',
  description: 'Convert a volume between ml, l, gal, qt, pt, cup, and floz.',
  usage: '"2 l to ml"',
  run: math_runUnitVolume,
});

registerTool({
  name: 'unit_speed',
  label: 'Speed converter',
  description: 'Convert a speed between mph, kmh, m/s, and knots.',
  usage: '"60 mph to kmh"',
  run: math_runUnitSpeed,
});

registerTool({
  name: 'unit_data',
  label: 'Data size converter',
  description: 'Convert a data size between B, KB, MB, GB, and TB (base 1024).',
  usage: '"2048 MB to GB"',
  run: math_runUnitData,
});

registerTool({
  name: 'unit_area',
  label: 'Area converter',
  description: 'Convert an area between m2, ft2, km2, mi2, acre, and ha.',
  usage: '"100 m2 to ft2"',
  run: math_runUnitArea,
});

registerTool({
  name: 'prime_check',
  label: 'Prime check',
  description: 'Check whether a whole number is prime (up to 1 trillion).',
  usage: 'a whole number, e.g. "97"',
  run: math_runPrimeCheck,
});

registerTool({
  name: 'gcd_lcm',
  label: 'GCD and LCM',
  description: 'Greatest common divisor and least common multiple of two whole numbers.',
  usage: '"12 18"',
  run: math_runGcdLcm,
});

registerTool({
  name: 'statistics',
  label: 'Statistics',
  description: 'Count, mean, median, mode, min, and max of a list of numbers.',
  usage: 'comma-separated numbers, e.g. "1, 2, 2, 3, 4"',
  run: math_runStatistics,
});

registerTool({
  name: 'roman_numerals',
  label: 'Roman numerals',
  description: 'Convert between decimal numbers (1-3999) and Roman numerals.',
  usage: '"42" (to Roman) or "XLII" (to decimal)',
  run: math_runRomanNumerals,
});
/* ---------------------------------------------------------------------------
 * Date & time — pure local computation with Date and Intl, no network.
 * ------------------------------------------------------------------------- */

/** Parse an ISO date (YYYY-MM-DD, read as UTC midnight) or ISO datetime. */
function dt_parseDate(input: string, tool: string, example: string): Date {
  const text = input.trim();
  if (!text) {
    throw new Error(`${tool} needs a date, e.g. ${example}`);
  }
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const d = new Date(Date.UTC(year, month - 1, day));
    if (
      d.getUTCFullYear() !== year ||
      d.getUTCMonth() !== month - 1 ||
      d.getUTCDate() !== day
    ) {
      throw new Error(`${tool}: "${text}" is not a real calendar date, e.g. ${example}`);
    }
    return d;
  }
  const d = new Date(text);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`${tool}: could not understand "${text}" as a date, e.g. ${example}`);
  }
  return d;
}

/** Format a Date as YYYY-MM-DD (UTC components). */
function dt_formatDate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Format a Date as YYYY-MM-DD HH:mm:ss (UTC components). */
function dt_formatDateTime(d: Date): string {
  const h = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  const s = String(d.getUTCSeconds()).padStart(2, '0');
  return `${dt_formatDate(d)} ${h}:${mi}:${s}`;
}

/** Plural helper: "1 day" vs "2 days". */
function dt_plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Split a millisecond span into whole days, leftover hours and minutes. */
function dt_splitSpan(ms: number): { days: number; hours: number; minutes: number } {
  const totalMinutes = Math.floor(ms / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes - days * 1440) / 60);
  const minutes = totalMinutes - days * 1440 - hours * 60;
  return { days, hours, minutes };
}

/** Parse "2026-01-01 to 2026-12-01" style two-date args. */
function dt_parseDateRange(
  args: string,
  tool: string,
  example: string,
): { start: Date; end: Date; startText: string; endText: string } {
  const match = /^(.+?)\s+to\s+(.+)$/i.exec(args.trim());
  if (!match) {
    throw new Error(`${tool} needs two dates joined by "to", e.g. ${example}`);
  }
  const startText = match[1].trim();
  const endText = match[2].trim();
  const start = dt_parseDate(startText, tool, example);
  const end = dt_parseDate(endText, tool, example);
  return { start, end, startText, endText };
}

/** ISO 8601 week number and its week-numbering year for a date. */
function dt_isoWeek(d: Date): { week: number; year: number } {
  const copy = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = (copy.getUTCDay() + 6) % 7;
  copy.setUTCDate(copy.getUTCDate() - dayNum + 3);
  const year = copy.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(year, 0, 4));
  const firstDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayNum + 3);
  const week = 1 + Math.round((copy.getTime() - firstThursday.getTime()) / (7 * 86400000));
  return { week, year };
}

/** Moon phase name and illumination % for a date. */
function dt_moonInfo(d: Date): { phase: string; illumination: number; ageDays: number } {
  const synodicMonth = 29.530588853;
  const newMoonEpoch = Date.UTC(2000, 0, 6, 18, 14); // known new moon, Jan 6 2000
  const ageDays =
    (((d.getTime() - newMoonEpoch) / 86400000) % synodicMonth + synodicMonth) % synodicMonth;
  const illumination = ((1 - Math.cos((2 * Math.PI * ageDays) / synodicMonth)) / 2) * 100;
  let phase: string;
  if (ageDays < 1.84566 || ageDays >= 27.68493) phase = 'New Moon';
  else if (ageDays < 5.53699) phase = 'Waxing Crescent';
  else if (ageDays < 9.22831) phase = 'First Quarter';
  else if (ageDays < 12.91963) phase = 'Waxing Gibbous';
  else if (ageDays < 16.61096) phase = 'Full Moon';
  else if (ageDays < 20.30228) phase = 'Waning Gibbous';
  else if (ageDays < 23.99361) phase = 'Last Quarter';
  else phase = 'Waning Crescent';
  return { phase, illumination, ageDays };
}

/** Offset in ms of a time zone at a given instant (positive east of UTC). */
function dt_zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const get = (type: string): number => {
    const part = parts.find((p) => p.type === type);
    return part ? Number(part.value) : 0;
  };
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - instant.getTime();
}

/** Format an instant in a time zone as "YYYY-MM-DD HH:mm:ss (Zone)". */
function dt_formatInZone(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).formatToParts(instant);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const zoneName = get('timeZoneName');
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}${zoneName ? ` ${zoneName}` : ''}`;
}

async function dt_runCurrentTime(_args: string): Promise<string> {
  const now = new Date();
  const utc = now.toISOString();
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  const pad = (n: number): string => String(n).padStart(2, '0');
  const local =
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${String(now.getMilliseconds()).padStart(3, '0')}${offset}`;
  return `Current time:\nUTC: ${utc}\nLocal: ${local}`;
}

async function dt_runUnixTimestamp(args: string): Promise<string> {
  const example = '"2026-01-01T00:00:00Z"';
  const text = args.trim();
  if (!text) {
    const nowSeconds = Math.floor(Date.now() / 1000);
    return `Current unix timestamp: ${nowSeconds} seconds since 1970-01-01T00:00:00Z.`;
  }
  const d = dt_parseDate(text, 'unix_timestamp', example);
  const seconds = Math.floor(d.getTime() / 1000);
  return `Unix timestamp for ${text}: ${seconds} seconds.`;
}

async function dt_runDateConvert(args: string): Promise<string> {
  const example = '"1767225600" or "2026-01-01T00:00:00Z"';
  const text = args.trim();
  if (!text) {
    throw new Error(`date_convert needs a unix timestamp or an ISO date, e.g. ${example}`);
  }
  if (/^-?\d+$/.test(text)) {
    const seconds = Number(text);
    const d = new Date(seconds * 1000);
    if (Number.isNaN(d.getTime())) {
      throw new Error(`date_convert: "${text}" is out of range, e.g. ${example}`);
    }
    return `${text} seconds is ${d.toISOString()} (UTC).`;
  }
  const d = dt_parseDate(text, 'date_convert', example);
  const seconds = Math.floor(d.getTime() / 1000);
  return `${text} is unix timestamp ${seconds} seconds.`;
}

async function dt_runDateDiff(args: string): Promise<string> {
  const example = '"2026-01-01 to 2026-12-01"';
  const { start, end, startText, endText } = dt_parseDateRange(args, 'date_diff', example);
  const ms = Math.abs(end.getTime() - start.getTime());
  const { days, hours, minutes } = dt_splitSpan(ms);
  const totalHours = Math.floor(ms / 3600000);
  const totalMinutes = Math.floor(ms / 60000);
  return (
    `From ${startText} to ${endText}: ${dt_plural(days, 'day')}, ` +
    `${dt_plural(hours, 'hour')}, ${dt_plural(minutes, 'minute')} ` +
    `(${totalHours} hours, ${totalMinutes} minutes total).`
  );
}

async function dt_runDateAdd(args: string): Promise<string> {
  const example = '"2026-01-01 + 30 days"';
  const match = /^(\S+)\s*\+\s*(\d+)\s*(days?|weeks?|months?|years?)\s*$/i.exec(args.trim());
  if (!match) {
    throw new Error(`date_add needs a date plus an amount, e.g. ${example}`);
  }
  const startText = match[1];
  const amount = Number(match[2]);
  const unit = match[3].toLowerCase();
  const d = dt_parseDate(startText, 'date_add', example);
  const result = new Date(d.getTime());
  if (unit.startsWith('day')) result.setUTCDate(result.getUTCDate() + amount);
  else if (unit.startsWith('week')) result.setUTCDate(result.getUTCDate() + amount * 7);
  else if (unit.startsWith('month')) result.setUTCMonth(result.getUTCMonth() + amount);
  else result.setUTCFullYear(result.getUTCFullYear() + amount);
  const unitLabel = amount === 1 ? unit.replace(/s$/, '') : unit.replace(/s$/, 's');
  return `${startText} + ${amount} ${unitLabel} = ${dt_formatDate(result)} (${dt_formatDateTime(result)} UTC).`;
}

async function dt_runDayOfWeek(args: string): Promise<string> {
  const example = '"2026-01-01"';
  const d = dt_parseDate(args, 'day_of_week', example);
  const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(d);
  return `${dt_formatDate(d)} is a ${weekday}.`;
}

async function dt_runAgeCalculator(args: string): Promise<string> {
  const example = '"1990-06-15"';
  const birth = dt_parseDate(args.trim(), 'age_calculator', example);
  const now = new Date();
  if (birth.getTime() > now.getTime()) {
    throw new Error(`age_calculator: birthdate ${args.trim()} is in the future, e.g. ${example}`);
  }
  const nowY = now.getUTCFullYear();
  const nowM = now.getUTCMonth();
  const nowD = now.getUTCDate();
  let years = nowY - birth.getUTCFullYear();
  if (
    nowM < birth.getUTCMonth() ||
    (nowM === birth.getUTCMonth() && nowD < birth.getUTCDate())
  ) {
    years -= 1;
  }
  const daysLived = Math.floor((now.getTime() - birth.getTime()) / 86400000);
  return (
    `Born ${dt_formatDate(birth)}: ${dt_plural(years, 'year')} old, ` +
    `${daysLived.toLocaleString('en-US')} days lived.`
  );
}

async function dt_runCountdown(args: string): Promise<string> {
  const example = '"2027-01-01"';
  const target = dt_parseDate(args, 'countdown', example);
  const now = new Date();
  const ms = target.getTime() - now.getTime();
  if (ms <= 0) {
    const ago = dt_splitSpan(-ms);
    return (
      `${dt_formatDate(target)} has already passed ` +
      `(${dt_plural(ago.days, 'day')}, ${dt_plural(ago.hours, 'hour')}, ${dt_plural(ago.minutes, 'minute')} ago).`
    );
  }
  const { days, hours, minutes } = dt_splitSpan(ms);
  return (
    `Until ${dt_formatDate(target)}: ${dt_plural(days, 'day')}, ` +
    `${dt_plural(hours, 'hour')}, ${dt_plural(minutes, 'minute')}.`
  );
}

async function dt_runWeekNumber(args: string): Promise<string> {
  const example = '"2026-01-01"';
  const text = args.trim();
  const d = text ? dt_parseDate(text, 'week_number', example) : new Date();
  const { week, year } = dt_isoWeek(d);
  return `${dt_formatDate(d)} falls in ISO week ${week} of ${year}.`;
}

async function dt_runBusinessDays(args: string): Promise<string> {
  const example = '"2026-01-01 to 2026-01-31"';
  const { start, end, startText, endText } = dt_parseDateRange(args, 'business_days', example);
  if (end.getTime() < start.getTime()) {
    throw new Error(`business_days: the end date must be after the start date, e.g. ${example}`);
  }
  let count = 0;
  const cursor = new Date(start.getTime());
  while (cursor.getTime() <= end.getTime()) {
    const day = cursor.getUTCDay();
    if (day >= 1 && day <= 5) count += 1;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  const totalDays = Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
  return (
    `From ${startText} to ${endText}: ${dt_plural(count, 'business day')} ` +
    `(Monday to Friday) out of ${dt_plural(totalDays, 'calendar day')}.`
  );
}

async function dt_runMoonPhase(args: string): Promise<string> {
  const example = '"2026-01-01"';
  const text = args.trim();
  const d = text ? dt_parseDate(text, 'moon_phase', example) : new Date();
  const { phase, illumination, ageDays } = dt_moonInfo(d);
  return (
    `Moon on ${dt_formatDate(d)}: ${phase}, ` +
    `${illumination.toFixed(1)}% illuminated (age ${ageDays.toFixed(1)} days into the 29.53-day cycle).`
  );
}

async function dt_runTimezoneConvert(args: string): Promise<string> {
  const example = '"2026-01-01T12:00:00 America/Denver to UTC"';
  const match = /^(.+?)\s+(\S+)\s+to\s+(\S+)\s*$/.exec(args.trim());
  if (!match) {
    throw new Error(
      `timezone_convert needs a datetime, a source zone, "to", and a target zone, e.g. ${example}`,
    );
  }
  const datetimeText = match[1].trim();
  const fromZone = match[2];
  const toZone = match[3];
  const dtMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(datetimeText);
  if (!dtMatch) {
    throw new Error(
      `timezone_convert: "${datetimeText}" is not a datetime like 2026-01-01T12:00:00, e.g. ${example}`,
    );
  }
  const year = Number(dtMatch[1]);
  const month = Number(dtMatch[2]);
  const day = Number(dtMatch[3]);
  const hour = Number(dtMatch[4]);
  const minute = Number(dtMatch[5]);
  const second = Number(dtMatch[6] ?? '0');
  if (
    month < 1 || month > 12 || day < 1 || day > 31 ||
    hour > 23 || minute > 59 || second > 59
  ) {
    throw new Error(
      `timezone_convert: "${datetimeText}" is not a real date and time, e.g. ${example}`,
    );
  }
  let fromOffset: number;
  let toFormatted: string;
  try {
    const guess = Date.UTC(year, month - 1, day, hour, minute, second);
    fromOffset = dt_zoneOffsetMs(new Date(guess), fromZone);
    const instant = new Date(guess - fromOffset);
    // Second pass: the offset at the resolved instant handles DST edges.
    const refined = dt_zoneOffsetMs(instant, fromZone);
    const finalInstant = refined === fromOffset ? instant : new Date(guess - refined);
    toFormatted = dt_formatInZone(finalInstant, toZone);
  } catch (err) {
    if (err instanceof RangeError) {
      throw new Error(
        `timezone_convert: "${fromZone}" or "${toZone}" is not a known time zone name, e.g. ${example}`,
      );
    }
    throw err;
  }
  void fromOffset;
  return `${datetimeText} in ${fromZone} is ${toFormatted} in ${toZone}.`;
}

registerTool({
  name: 'current_time',
  label: 'Current time',
  description: 'Current time in UTC and local time as ISO strings.',
  usage: 'no arguments needed',
  run: dt_runCurrentTime,
});

registerTool({
  name: 'unix_timestamp',
  label: 'Unix timestamp',
  description: 'Current unix timestamp, or the timestamp for an ISO date.',
  usage: 'empty for now, or an ISO date, e.g. "2026-01-01T00:00:00Z"',
  run: dt_runUnixTimestamp,
});

registerTool({
  name: 'date_convert',
  label: 'Date convert',
  description: 'Convert between a unix timestamp (seconds) and an ISO date.',
  usage: 'a unix timestamp or an ISO date, e.g. "1767225600" or "2026-01-01T00:00:00Z"',
  run: dt_runDateConvert,
});

registerTool({
  name: 'date_diff',
  label: 'Date difference',
  description: 'Days, hours and minutes between two dates.',
  usage: 'two dates joined by "to", e.g. "2026-01-01 to 2026-12-01"',
  run: dt_runDateDiff,
});

registerTool({
  name: 'date_add',
  label: 'Date add',
  description: 'Add days, weeks, months or years to a date.',
  usage: 'a date plus an amount, e.g. "2026-01-01 + 30 days"',
  run: dt_runDateAdd,
});

registerTool({
  name: 'day_of_week',
  label: 'Day of week',
  description: 'The weekday name for a date.',
  usage: 'a date, e.g. "2026-01-01"',
  run: dt_runDayOfWeek,
});

registerTool({
  name: 'age_calculator',
  label: 'Age calculator',
  description: 'Age in years and days lived from a birthdate.',
  usage: 'a birthdate, e.g. "1990-06-15"',
  run: dt_runAgeCalculator,
});

registerTool({
  name: 'countdown',
  label: 'Countdown',
  description: 'Days, hours and minutes until a future date.',
  usage: 'a future date, e.g. "2027-01-01"',
  run: dt_runCountdown,
});

registerTool({
  name: 'week_number',
  label: 'Week number',
  description: 'ISO week number and year for a date (today if empty).',
  usage: 'a date, e.g. "2026-01-01", or empty for today',
  run: dt_runWeekNumber,
});

registerTool({
  name: 'business_days',
  label: 'Business days',
  description: 'Count of Monday-to-Friday days between two dates.',
  usage: 'two dates joined by "to", e.g. "2026-01-01 to 2026-01-31"',
  run: dt_runBusinessDays,
});

registerTool({
  name: 'moon_phase',
  label: 'Moon phase',
  description: 'Moon phase name and illumination for a date (today if empty).',
  usage: 'a date, e.g. "2026-01-01", or empty for today',
  run: dt_runMoonPhase,
});

registerTool({
  name: 'timezone_convert',
  label: 'Time zone convert',
  description: 'Convert a datetime from one time zone to another.',
  usage: 'a datetime, a source zone, "to", and a target zone, e.g. "2026-01-01T12:00:00 America/Denver to UTC"',
  run: dt_runTimezoneConvert,
});
/* ---------------------------------------------------------------------------
 * Encoding — hashes, hex, JSON, HTML entities, colour, and CSV conversion.
 * All local computation, no network.
 * ------------------------------------------------------------------------- */

function enc_requireText(args: string, tool: string, example: string): string {
  const text = args.trim();
  if (!text) throw new Error(`${tool} needs input text, e.g. ${example}`);
  return text;
}

function enc_bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function enc_digest(algorithm: string, args: string, tool: string, example: string): Promise<string> {
  const text = enc_requireText(args, tool, example);
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error(`${tool} needs crypto.subtle, which is unavailable in this environment`);
  const data = new TextEncoder().encode(text);
  const hash = await subtle.digest(algorithm, data);
  return enc_bytesToHex(new Uint8Array(hash));
}

async function runSha256(args: string): Promise<string> {
  const hex = await enc_digest('SHA-256', args, 'sha256', '"hello"');
  return `SHA-256("${args.trim()}") = ${hex}`;
}

async function runSha512(args: string): Promise<string> {
  const hex = await enc_digest('SHA-512', args, 'sha512', '"hello"');
  return `SHA-512("${args.trim()}") = ${hex}`;
}

async function runSha1(args: string): Promise<string> {
  const hex = await enc_digest('SHA-1', args, 'sha1', '"hello"');
  return `SHA-1("${args.trim()}") = ${hex}`;
}

async function runHexEncode(args: string): Promise<string> {
  const text = enc_requireText(args, 'hex_encode', '"hello"');
  return enc_bytesToHex(new TextEncoder().encode(text));
}

async function runHexDecode(args: string): Promise<string> {
  const hex = enc_requireText(args, 'hex_decode', '"68656c6c6f"').replace(/\s+/g, '');
  if (hex.length % 2 !== 0) {
    throw new Error('hex_decode needs an even-length hex string, e.g. "68656c6c6f"');
  }
  if (!/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error('hex_decode needs only hex characters (0-9, a-f), e.g. "68656c6c6f"');
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return new TextDecoder().decode(bytes);
}

function enc_parseJson(args: string, tool: string, example: string): unknown {
  const text = enc_requireText(args, tool, example);
  try {
    return JSON.parse(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${tool}: invalid JSON — ${message}`);
  }
}

async function runJsonPretty(args: string): Promise<string> {
  const value = enc_parseJson(args, 'json_pretty', `'{"a":1}'`);
  return JSON.stringify(value, null, 2);
}

async function runJsonValidate(args: string): Promise<string> {
  const text = enc_requireText(args, 'json_validate', `'{"a":1}'`);
  try {
    JSON.parse(text);
    return 'Valid JSON';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Invalid JSON: ${message}`;
  }
}

async function runJsonMinify(args: string): Promise<string> {
  const value = enc_parseJson(args, 'json_minify', `'{"a": 1}'`);
  return JSON.stringify(value);
}

async function runHtmlEscape(args: string): Promise<string> {
  const text = enc_requireText(args, 'html_escape', `'"<b>hi</b>"'`);
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function runHtmlUnescape(args: string): Promise<string> {
  const text = enc_requireText(args, 'html_unescape', `'"&lt;b&gt;hi&lt;/b&gt;"'`);
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function enc_parseHexColor(input: string): [number, number, number] {
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(input);
  if (!match) return [-1, -1, -1];
  let hex = match[1];
  if (hex.length === 3) hex = [...hex].map((c) => c + c).join('');
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
  ];
}

function enc_rgbToHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

async function runColorConvert(args: string): Promise<string> {
  const input = enc_requireText(args, 'color_convert', '"#ff5733" or "rgb(255, 87, 51)"');
  const rgbMatch = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i.exec(input);
  if (rgbMatch) {
    const [r, g, b] = rgbMatch.slice(1).map(Number);
    if ([r, g, b].some((v) => v > 255)) {
      throw new Error('color_convert needs each rgb value between 0 and 255, e.g. "rgb(255, 87, 51)"');
    }
    return `rgb(${r}, ${g}, ${b}) = ${enc_rgbToHex(r, g, b)}`;
  }
  const [r, g, b] = enc_parseHexColor(input);
  if (r < 0) {
    throw new Error('color_convert needs a hex color like "#ff5733" or an rgb color like "rgb(255, 87, 51)"');
  }
  return `${input.toLowerCase()} = rgb(${r}, ${g}, ${b})`;
}

function enc_relativeLuminance(r: number, g: number, b: number): number {
  const linear = (v: number): number => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

async function runColorContrast(args: string): Promise<string> {
  const input = enc_requireText(args, 'color_contrast', '"#000000 #ffffff"');
  const parts = input.split(/\s+/).filter(Boolean);
  if (parts.length !== 2) {
    throw new Error('color_contrast needs two hex colors, e.g. "#000000 #ffffff"');
  }
  const parsed = parts.map((p) => enc_parseHexColor(p));
  if (parsed.some(([r]) => r < 0)) {
    throw new Error('color_contrast needs two hex colors, e.g. "#000000 #ffffff"');
  }
  const [l1, l2] = parsed.map(([r, g, b]) => enc_relativeLuminance(r, g, b));
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  const ratio = (lighter + 0.05) / (darker + 0.05);
  const rounded = ratio.toFixed(2);
  const passes = ratio >= 4.5;
  return (
    `Contrast ratio ${parts[0].toLowerCase()} vs ${parts[1].toLowerCase()}: ${rounded}:1 — ` +
    `${passes ? 'Passes' : 'Fails'} WCAG AA for normal text (needs 4.5:1).`
  );
}

function enc_parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw new Error('csv_to_json: unterminated quoted field in the CSV text');
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ''));
}

async function runCsvToJson(args: string): Promise<string> {
  const text = enc_requireText(args, 'csv_to_json', `'"name,age\\nAda,36"'`);
  const rows = enc_parseCsv(text);
  if (rows.length < 1) throw new Error('csv_to_json needs CSV text with a header row, e.g. "name,age\\nAda,36"');
  const headers = rows[0].map((h) => h.trim());
  if (headers.some((h) => !h)) {
    throw new Error('csv_to_json needs a header name for every column, e.g. "name,age\\nAda,36"');
  }
  const objects = rows.slice(1).map((row) => {
    const obj: Record<string, string> = {};
    headers.forEach((header, i) => {
      obj[header] = row[i] ?? '';
    });
    return obj;
  });
  return JSON.stringify(objects, null, 2);
}

registerTool({
  name: 'sha256',
  label: 'SHA-256',
  description: 'Hash text with SHA-256 and return the hex digest.',
  usage: 'text to hash, e.g. "hello"',
  run: runSha256,
});

registerTool({
  name: 'sha512',
  label: 'SHA-512',
  description: 'Hash text with SHA-512 and return the hex digest.',
  usage: 'text to hash, e.g. "hello"',
  run: runSha512,
});

registerTool({
  name: 'sha1',
  label: 'SHA-1',
  description: 'Hash text with SHA-1 and return the hex digest.',
  usage: 'text to hash, e.g. "hello"',
  run: runSha1,
});

registerTool({
  name: 'hex_encode',
  label: 'Hex Encode',
  description: 'Encode text as hexadecimal.',
  usage: 'text to encode, e.g. "hello"',
  run: runHexEncode,
});

registerTool({
  name: 'hex_decode',
  label: 'Hex Decode',
  description: 'Decode a hex string back to text.',
  usage: 'a hex string, e.g. "68656c6c6f"',
  run: runHexDecode,
});

registerTool({
  name: 'json_pretty',
  label: 'JSON Pretty',
  description: 'Pretty-print JSON with 2-space indentation.',
  usage: 'JSON text, e.g. \'{"a":1}\'',
  run: runJsonPretty,
});

registerTool({
  name: 'json_validate',
  label: 'JSON Validate',
  description: 'Check whether text is valid JSON.',
  usage: 'JSON text, e.g. \'{"a":1}\'',
  run: runJsonValidate,
});

registerTool({
  name: 'json_minify',
  label: 'JSON Minify',
  description: 'Minify JSON by removing extra whitespace.',
  usage: 'JSON text, e.g. \'{"a": 1}\'',
  run: runJsonMinify,
});

registerTool({
  name: 'html_escape',
  label: 'HTML Escape',
  description: 'Escape HTML special characters (& < > " \').',
  usage: 'text to escape, e.g. "<b>hi</b>"',
  run: runHtmlEscape,
});

registerTool({
  name: 'html_unescape',
  label: 'HTML Unescape',
  description: 'Unescape HTML entities back to plain text.',
  usage: 'escaped text, e.g. "&lt;b&gt;hi&lt;/b&gt;"',
  run: runHtmlUnescape,
});

registerTool({
  name: 'color_convert',
  label: 'Color Convert',
  description: 'Convert a color between hex and rgb.',
  usage: 'a hex color like "#ff5733" or an rgb color like "rgb(255, 87, 51)"',
  run: runColorConvert,
});

registerTool({
  name: 'color_contrast',
  label: 'Color Contrast',
  description: 'WCAG contrast ratio between two hex colors, with the AA verdict.',
  usage: 'two hex colors, e.g. "#000000 #ffffff"',
  run: runColorContrast,
});

registerTool({
  name: 'csv_to_json',
  label: 'CSV to JSON',
  description: 'Convert CSV text (first row headers) to a JSON array of objects.',
  usage: 'CSV text, e.g. "name,age\\nAda,36"',
  run: runCsvToJson,
});
/* ---------------------------------------------------------------------------
 * Random — local dice, coin flips, numbers, colors, dates, words and bytes.
 * Pure computation, no network. Randomness comes from crypto.getRandomValues
 * where available, with a Math.random fallback only if crypto is unavailable.
 * ------------------------------------------------------------------------- */

/** Uniform random integer in [min, max] inclusive, via crypto when available. */
function rnd_randomInt(min: number, max: number): number {
  const span = max - min + 1;
  const g = globalThis.crypto;
  if (g && typeof g.getRandomValues === 'function') {
    // Rejection sampling so the result is uniform even when span does not
    // divide 2^32 evenly.
    const limit = Math.floor(0x100000000 / span) * span;
    const buf = new Uint32Array(1);
    let value: number;
    do {
      g.getRandomValues(buf);
      value = buf[0] as number;
    } while (value >= limit);
    return min + (value % span);
  }
  // Fallback only when crypto.getRandomValues is unavailable.
  return min + Math.floor(Math.random() * span);
}

/** `count` random bytes, via crypto when available, Math.random otherwise. */
function rnd_randomBytes(count: number): Uint8Array {
  const g = globalThis.crypto;
  const bytes = new Uint8Array(count);
  if (g && typeof g.getRandomValues === 'function') {
    g.getRandomValues(bytes);
    return bytes;
  }
  // Fallback only when crypto.getRandomValues is unavailable.
  for (let i = 0; i < count; i++) bytes[i] = Math.floor(Math.random() * 256);
  return bytes;
}

/** Parse a strict YYYY-MM-DD date, or null when the text is not a real date. */
function rnd_parseDate(text: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

/** Format a UTC date as YYYY-MM-DD. */
function rnd_formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Weekday name for a UTC date, e.g. "Tuesday". */
function rnd_weekday(date: Date): string {
  return new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(date);
}

const RND_WORDS: string[] = [
  'apple', 'banana', 'orange', 'grape', 'lemon', 'peach', 'mango', 'berry',
  'river', 'mountain', 'forest', 'desert', 'ocean', 'valley', 'meadow', 'island',
  'cloud', 'thunder', 'breeze', 'sunset', 'sunrise', 'rainbow', 'snowfall', 'autumn',
  'garden', 'bridge', 'castle', 'village', 'market', 'harbor', 'tower', 'lantern',
  'silver', 'golden', 'copper', 'crystal', 'marble', 'velvet', 'amber', 'ivory',
  'eagle', 'falcon', 'sparrow', 'dolphin', 'turtle', 'rabbit', 'badger', 'otter',
  'whisper', 'journey', 'mystery', 'wonder', 'courage', 'wisdom', 'honor', 'spirit',
  'melody', 'harmony', 'rhythm', 'poetry', 'story', 'legend', 'myth', 'dream',
  'compass', 'anchor', 'sailor', 'voyage', 'harvest', 'meadowlark', 'firefly', 'moonlight',
  'starlight', 'ember', 'flame', 'frost', 'glacier', 'prairie', 'canyon', 'waterfall',
  'emerald', 'sapphire', 'ruby', 'topaz', 'opal', 'pearl', 'jade', 'onyx',
  'falconer', 'wanderer', 'traveler', 'pioneer', 'explorer', 'builder', 'maker', 'weaver',
  'lantern', 'candle', 'mirror', 'sunbeam', 'doorway', 'pathway', 'crossing', 'horizon',
  'meadow', 'willow', 'cedar', 'maple', 'birch', 'aspen', 'elm', 'oak',
  'baker', 'farmer', 'sailor', 'pilot', 'doctor', 'teacher', 'singer', 'painter',
  'winter', 'spring', 'summer', 'autumn', 'morning', 'evening', 'midnight', 'noonday',
];

async function runDiceRoll(args: string): Promise<string> {
  const input = args.trim();
  const match = /^(\d+)d(\d+)$/i.exec(input);
  if (!match) {
    throw new Error('dice_roll needs dice in NdM form, e.g. "2d6" or "1d20"');
  }
  const count = Number(match[1]);
  const sides = Number(match[2]);
  if (count < 1 || count > 100) {
    throw new Error('dice_roll needs 1 to 100 dice, e.g. "2d6"');
  }
  if (sides < 2 || sides > 1000) {
    throw new Error('dice_roll needs dice with 2 to 1000 sides, e.g. "2d6"');
  }
  const rolls: number[] = [];
  for (let i = 0; i < count; i++) rolls.push(rnd_randomInt(1, sides));
  const total = rolls.reduce((sum, roll) => sum + roll, 0);
  return `Rolled ${count}d${sides}: ${rolls.join(', ')} (total ${total})`;
}

async function runCoinFlip(_args: string): Promise<string> {
  return rnd_randomInt(0, 1) === 0 ? 'Coin flip: heads' : 'Coin flip: tails';
}

async function runRandomNumber(args: string): Promise<string> {
  const input = args.trim();
  const match = /^(-?\d+)\s*-\s*(-?\d+)$/.exec(input);
  if (!match) {
    throw new Error('random_number needs a min-max range, e.g. "1-100"');
  }
  const min = Number(match[1]);
  const max = Number(match[2]);
  if (min > max) {
    throw new Error(`random_number needs the minimum first, e.g. "1-100" (got "${input}")`);
  }
  if (max - min > 1000000000) {
    throw new Error('random_number needs a range no wider than 1,000,000,000, e.g. "1-100"');
  }
  return `Random number between ${min} and ${max}: ${rnd_randomInt(min, max)}`;
}

async function runRandomColor(_args: string): Promise<string> {
  const bytes = rnd_randomBytes(3);
  const r = bytes[0] as number;
  const g = bytes[1] as number;
  const b = bytes[2] as number;
  const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  return `Random color: ${hex} (rgb ${r}, ${g}, ${b})`;
}

async function runRandomDate(args: string): Promise<string> {
  const input = args.trim();
  const match = /^(\d{4}-\d{2}-\d{2})\s+to\s+(\d{4}-\d{2}-\d{2})$/i.exec(input);
  if (!match) {
    throw new Error('random_date needs a date range, e.g. "2026-01-01 to 2026-12-31"');
  }
  const start = rnd_parseDate(match[1] as string);
  const end = rnd_parseDate(match[2] as string);
  if (!start || !end) {
    throw new Error('random_date needs real dates in YYYY-MM-DD form, e.g. "2026-01-01 to 2026-12-31"');
  }
  if (start.getTime() > end.getTime()) {
    throw new Error(`random_date needs the earlier date first, e.g. "2026-01-01 to 2026-12-31" (got "${input}")`);
  }
  const spanDays = Math.floor((end.getTime() - start.getTime()) / 86400000);
  const picked = new Date(start.getTime() + rnd_randomInt(0, spanDays) * 86400000);
  return `Random date between ${rnd_formatDate(start)} and ${rnd_formatDate(end)}: ${rnd_formatDate(picked)} (${rnd_weekday(picked)})`;
}

async function runRandomWord(_args: string): Promise<string> {
  const word = RND_WORDS[rnd_randomInt(0, RND_WORDS.length - 1)] as string;
  return `Random word: ${word}`;
}

async function runRandomHex(args: string): Promise<string> {
  const input = args.trim();
  let count = 8;
  if (input) {
    if (!/^\d+$/.test(input)) {
      throw new Error('random_hex needs a byte count, e.g. 8');
    }
    count = Number(input);
    if (count < 1 || count > 128) {
      throw new Error('random_hex needs a byte count from 1 to 128, e.g. 8');
    }
  }
  const bytes = rnd_randomBytes(count);
  const hex = [...bytes].map((v) => v.toString(16).padStart(2, '0')).join('');
  return `Random hex (${count} byte${count === 1 ? '' : 's'}): ${hex}`;
}

registerTool({
  name: 'dice_roll',
  label: 'Dice Roll',
  description: 'Roll dice in NdM form and return each roll plus the total.',
  usage: 'dice in NdM form, e.g. "2d6" or "1d20"',
  run: runDiceRoll,
});

registerTool({
  name: 'coin_flip',
  label: 'Coin Flip',
  description: 'Flip a coin and return heads or tails.',
  usage: 'no arguments needed',
  run: runCoinFlip,
});

registerTool({
  name: 'random_number',
  label: 'Random Number',
  description: 'Return a random integer in a min-max range, inclusive.',
  usage: 'a min-max range, e.g. "1-100"',
  run: runRandomNumber,
});

registerTool({
  name: 'random_color',
  label: 'Random Color',
  description: 'Return a random color as a hex code with its RGB values.',
  usage: 'no arguments needed',
  run: runRandomColor,
});

registerTool({
  name: 'random_date',
  label: 'Random Date',
  description: 'Return a random date within a date range.',
  usage: 'a date range, e.g. "2026-01-01 to 2026-12-31"',
  run: runRandomDate,
});

registerTool({
  name: 'random_word',
  label: 'Random Word',
  description: 'Return a random common English word.',
  usage: 'no arguments needed',
  run: runRandomWord,
});

registerTool({
  name: 'random_hex',
  label: 'Random Hex',
  description: 'Return random bytes as a hex string.',
  usage: 'a byte count, e.g. 8 (default 8)',
  run: runRandomHex,
});
