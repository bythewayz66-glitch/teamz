import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateExpression,
  executeTool,
  inventoryText,
  listTools,
  registerTool,
} from './tools';

describe('evaluateExpression', () => {
  it.each([
    ['2 + 3 * 4', 14],
    ['(2 + 3) * 4', 20],
    ['10 / 4', 2.5],
    ['2^3^2', 512], // ^ is right-associative
    ['-5 + 3', -2],
    ['sqrt(16) + 1', 5],
    ['abs(0 - 7)', 7],
    ['min(3, 1, 2)', 1],
    ['max(3, 1, 2)', 3],
    ['pi * 2', Math.PI * 2],
    ['10 % 3', 1],
  ])('evaluates %s = %s', (expr, expected) => {
    expect(evaluateExpression(expr)).toBeCloseTo(expected, 10);
  });

  it.each([
    ['1 / 0', 'division by zero'],
    ['1 % 0', 'modulo by zero'],
    ['sqrt(-1)', 'sqrt of a negative number'],
    ['foo(1)', 'unknown function'],
    ['2 +', 'unexpected end'],
    ['(2 + 3', 'missing closing parenthesis'],
    ['2 3', 'trailing characters'],
    ['', 'empty expression'],
    ['process.exit()', 'unexpected character'],
  ])('rejects %s (%s)', (expr) => {
    expect(() => evaluateExpression(expr)).toThrow();
  });
});

describe('executeTool', () => {
  it('runs the calculator and returns its result', async () => {
    const result = await executeTool('calculator', '2 + 3 * 4');
    expect(result).toEqual({ ok: true, output: '2 + 3 * 4 = 14', tool: 'calculator' });
  });

  it('surfaces a calculator error instead of throwing', async () => {
    const result = await executeTool('calculator', '1 / 0');
    expect(result.ok).toBe(false);
    expect(result.tool).toBe('calculator');
    expect(result.output).toContain('division by zero');
  });

  it('reports an unknown tool instead of throwing', async () => {
    const result = await executeTool('nope', 'x');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('unknown tool: nope');
    expect(result.output).toContain('wikipedia');
  });

  it('surfaces a throwing tool as a failed result', async () => {
    registerTool({
      name: 'boom',
      label: 'Boom',
      description: 'Always fails.',
      usage: 'anything',
      run: async () => {
        throw new Error('kaboom');
      },
    });
    const result = await executeTool('boom', '');
    expect(result).toEqual({ ok: false, output: 'boom failed: kaboom', tool: 'boom' });
  });
});

describe('tool inventory', () => {
  it('registers the three built-in tools', () => {
    expect(listTools().map((t) => t.name)).toEqual(
      expect.arrayContaining(['wikipedia', 'weather', 'calculator']),
    );
  });

  it('describes only the enabled tools', () => {
    const text = inventoryText(['calculator']);
    expect(text).toContain('calculator');
    expect(text).not.toContain('wikipedia');
    expect(text).toContain('math expression');
  });
});

describe('wikipedia + weather (stubbed fetch, real response shapes)', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('wikipedia returns the article summary', async () => {
    globalThis.fetch = vi.fn(async (url: string | URL) => {
      expect(String(url)).toContain('en.wikipedia.org/api/rest_v1/page/summary/Ada%20Lovelace');
      return jsonResponse({
        title: 'Ada Lovelace',
        extract: 'Augusta Ada King, Countess of Lovelace, was an English mathematician.',
        content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Ada_Lovelace' } },
      });
    }) as unknown as typeof fetch;
    const result = await executeTool('wikipedia', 'Ada Lovelace');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Ada Lovelace');
    expect(result.output).toContain('English mathematician');
    expect(result.output).toContain('https://en.wikipedia.org/wiki/Ada_Lovelace');
  });

  it('wikipedia falls back to search when the title misses', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL) => {
      calls.push(String(url));
      if (String(url).includes('opensearch')) {
        return jsonResponse(['ada', ['Ada Lovelace'], [], []]);
      }
      if (String(url).includes('Ada%20Lovelace')) {
        return jsonResponse({
          title: 'Ada Lovelace',
          extract: 'English mathematician.',
          content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Ada_Lovelace' } },
        });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;
    const result = await executeTool('wikipedia', 'ada lovelace the mathematician');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Ada Lovelace');
    expect(calls.some((c) => c.includes('opensearch'))).toBe(true);
  });

  it('wikipedia says so when nothing matches', async () => {
    globalThis.fetch = vi.fn(async (url: string | URL) => {
      if (String(url).includes('opensearch')) return jsonResponse(['zzz', [], [], []]);
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;
    const result = await executeTool('wikipedia', 'zzzqqq');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('No Wikipedia article found');
  });

  it('weather geocodes then forecasts', async () => {
    globalThis.fetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('geocoding-api.open-meteo.com')) {
        expect(u).toContain('name=Denver');
        return jsonResponse({
          results: [
            { name: 'Denver', admin1: 'Colorado', country: 'United States', latitude: 39.74, longitude: -104.99 },
          ],
        });
      }
      expect(u).toContain('latitude=39.74');
      expect(u).toContain('longitude=-104.99');
      return jsonResponse({
        current: {
          temperature_2m: 18,
          relative_humidity_2m: 30,
          apparent_temperature: 17,
          wind_speed_10m: 12,
          weather_code: 1,
        },
        daily: {
          time: ['2026-11-25', '2026-11-26', '2026-11-27'],
          temperature_2m_max: [22, 20, 19],
          temperature_2m_min: [5, 4, 3],
          precipitation_probability_max: [10, 20, 0],
        },
      });
    }) as unknown as typeof fetch;
    const result = await executeTool('weather', 'Denver');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Denver, Colorado, United States');
    expect(result.output).toContain('18°C');
    expect(result.output).toContain('mainly clear');
    expect(result.output).toContain('2026-11-25: 5°C – 22°C, 10% chance of precipitation.');
  });

  it('weather says so for an unknown place', async () => {
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ results: [] }),
    ) as unknown as typeof fetch;
    const result = await executeTool('weather', 'Nowhereville');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Could not find a place called "Nowhereville"');
  });
});
describe('reference tools', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  function setFetch(handler: (url: string) => Response): void {
    globalThis.fetch = vi.fn(async (input: string | URL) => handler(String(input))) as unknown as typeof fetch;
  }

  it('dictionary returns definitions with part of speech', async () => {
    setFetch((url) => {
      expect(url).toContain('api.dictionaryapi.dev/api/v2/entries/en/hello');
      return jsonResponse([
        {
          word: 'hello',
          meanings: [
            { partOfSpeech: 'noun', definitions: [{ definition: 'A greeting.' }] },
            { partOfSpeech: 'verb', definitions: [{ definition: 'To greet.' }] },
          ],
        },
      ]);
    });
    const result = await executeTool('dictionary', 'hello');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('hello:');
    expect(result.output).toContain('(noun) A greeting.');
    expect(result.output).toContain('(verb) To greet.');
  });

  it('dictionary says so for an unknown word', async () => {
    setFetch(() => jsonResponse({ title: 'No Definitions Found' }, 404));
    const result = await executeTool('dictionary', 'zzzqqq');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('No dictionary entry found for "zzzqqq"');
  });

  it('word_related returns synonyms and related words', async () => {
    const calls: string[] = [];
    setFetch((url) => {
      calls.push(url);
      if (url.includes('rel_syn=happy')) {
        return jsonResponse([{ word: 'blessed' }, { word: 'blissful' }]);
      }
      expect(url).toContain('ml=happy');
      return jsonResponse([{ word: 'glad' }, { word: 'joy' }]);
    });
    const result = await executeTool('word_related', 'happy');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Synonyms: blessed, blissful.');
    expect(result.output).toContain('Related: glad, joy.');
    expect(calls.length).toBe(2);
  });

  it('countries returns capital, region and population', async () => {
    setFetch((url) => {
      if (url.includes('indicator/SP.POP.TOTL')) {
        expect(url).toContain('/country/FRA/');
        return jsonResponse([{}, [{ value: 68551653 }]]);
      }
      expect(url).toContain('api.worldbank.org/v2/country/');
      return jsonResponse([
        {},
        [
          {
            id: 'FRA',
            iso2Code: 'FR',
            name: 'France',
            capitalCity: 'Paris',
            region: { value: 'Europe & Central Asia' },
            incomeLevel: { value: 'High income' },
            latitude: '46.0',
            longitude: '2.0',
          },
        ],
      ]);
    });
    const result = await executeTool('countries', 'France');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('France:');
    expect(result.output).toContain('Capital: Paris.');
    expect(result.output).toContain('Region: Europe & Central Asia.');
    expect(result.output).toContain('Population (2024): 68,551,653.');
  });

  it('exchange_rates lists major currencies', async () => {
    setFetch((url) => {
      expect(url).toBe('https://api.frankfurter.app/latest?from=USD');
      return jsonResponse({ amount: 1, base: 'USD', date: '2026-12-01', rates: { EUR: 0.92, GBP: 0.77, JPY: 159.87 } });
    });
    const result = await executeTool('exchange_rates', 'USD');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Exchange rates for 1 USD (2026-12-01):');
    expect(result.output).toContain('1 USD = 0.92 EUR');
    expect(result.output).toContain('1 USD = 159.87 JPY');
  });

  it('currency_convert converts an amount', async () => {
    setFetch((url) => {
      expect(url).toBe('https://api.frankfurter.app/latest?amount=100&from=USD&to=EUR');
      return jsonResponse({ amount: 100, base: 'USD', date: '2026-12-01', rates: { EUR: 91.68 } });
    });
    const result = await executeTool('currency_convert', '100 USD to EUR');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('100 USD = 91.68 EUR');
  });

  it('currency_convert rejects bad input', async () => {
    const result = await executeTool('currency_convert', 'one hundred dollars');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('currency_convert needs an amount');
  });

  it('holidays lists the year holidays', async () => {
    setFetch((url) => {
      expect(url).toBe('https://date.nager.at/api/v3/publicholidays/2026/US');
      return jsonResponse([
        { date: '2026-01-01', name: "New Year's Day" },
        { date: '2026-07-04', name: 'Independence Day' },
      ]);
    });
    const result = await executeTool('holidays', '2026 US');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Public holidays in US, 2026:');
    expect(result.output).toContain("2026-01-01 — New Year's Day");
    expect(result.output).toContain('2026-07-04 — Independence Day');
  });

  it('world_time returns local time, offset and day of year', async () => {
    setFetch((url) => {
      expect(url).toContain('timeapi.io/api/time/current/zone?timeZone=America%2FDenver');
      return jsonResponse({
        year: 2026,
        month: 12,
        day: 1,
        hour: 18,
        minute: 30,
        seconds: 20,
        dateTime: '2026-12-01T18:30:20',
        timeZone: 'America/Denver',
        dayOfWeek: 'Tuesday',
        dstActive: false,
      });
    });
    const result = await executeTool('world_time', 'America/Denver');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Local time in America/Denver: 2026-12-01 18:30 (Tuesday).');
    expect(result.output).toContain('UTC offset: UTC-');
    expect(result.output).toContain('Day 335 of 2026.');
    expect(result.output).toContain('Daylight saving time: not active.');
  });

  it('sunrise_sunset returns sun times and day length', async () => {
    setFetch((url) => {
      expect(url).toContain('api.sunrise-sunset.org/json?lat=39.74&lng=-104.99&formatted=0');
      return jsonResponse({
        results: {
          sunrise: '2026-12-02T14:03:03+00:00',
          sunset: '2026-12-02T23:35:53+00:00',
          solar_noon: '2026-12-02T18:49:28+00:00',
          day_length: 34370,
        },
      });
    });
    const result = await executeTool('sunrise_sunset', '39.74,-104.99');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Sunrise: 2026-12-02T14:03:03+00:00.');
    expect(result.output).toContain('Sunset: 2026-12-02T23:35:53+00:00.');
    expect(result.output).toContain('Day length: 9h 33m.');
  });

  it('sunrise_sunset rejects bad coordinates', async () => {
    const result = await executeTool('sunrise_sunset', 'Denver');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('sunrise_sunset needs latitude and longitude');
  });

  it('iss_location returns position, altitude and velocity', async () => {
    setFetch((url) => {
      expect(url).toBe('https://api.wheretheiss.at/v1/satellites/25544');
      return jsonResponse({
        latitude: 33.05,
        longitude: -115.08,
        altitude: 416.44,
        velocity: 27603.12,
        visibility: 'visible',
      });
    });
    const result = await executeTool('iss_location', '');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Latitude: 33.05, longitude: -115.08.');
    expect(result.output).toContain('Altitude: 416.4 km.');
    expect(result.output).toContain('Velocity: 27,603 km/h.');
  });

  it('hacker_news returns top stories with points and links', async () => {
    setFetch((url) => {
      expect(url).toContain('hn.algolia.com/api/v1/search?query=rust&tags=story&hitsPerPage=5');
      return jsonResponse({
        hits: [
          { title: 'Rust 1.90 released', points: 420, url: 'https://example.com/rust', objectID: '1' },
          { title: 'Why Rust', points: 88, url: null, objectID: '2' },
        ],
      });
    });
    const result = await executeTool('hacker_news', 'rust');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Rust 1.90 released (420 points)');
    expect(result.output).toContain('https://example.com/rust');
    expect(result.output).toContain('https://news.ycombinator.com/item?id=2');
  });

  it('github_repo returns top repos with stars', async () => {
    setFetch((url) => {
      expect(url).toContain('api.github.com/search/repositories?q=react&per_page=5&sort=stars');
      return jsonResponse({
        items: [
          {
            full_name: 'facebook/react',
            stargazers_count: 230000,
            description: 'A JavaScript library for building user interfaces.',
            html_url: 'https://github.com/facebook/react',
          },
        ],
      });
    });
    const result = await executeTool('github_repo', 'react');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('facebook/react — 230,000 stars');
    expect(result.output).toContain('A JavaScript library for building user interfaces.');
    expect(result.output).toContain('https://github.com/facebook/react');
  });

  it('github_user returns profile details', async () => {
    setFetch((url) => {
      expect(url).toBe('https://api.github.com/users/torvalds');
      return jsonResponse({
        login: 'torvalds',
        name: 'Linus Torvalds',
        bio: 'Linux kernel creator.',
        public_repos: 7,
        followers: 200000,
        following: 0,
        html_url: 'https://github.com/torvalds',
      });
    });
    const result = await executeTool('github_user', 'torvalds');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Linus Torvalds (@torvalds):');
    expect(result.output).toContain('Linux kernel creator.');
    expect(result.output).toContain('Public repos: 7.');
    expect(result.output).toContain('Followers: 200,000.');
  });

  it('github_user says so for an unknown user', async () => {
    setFetch(() => jsonResponse({ message: 'Not Found' }, 404));
    const result = await executeTool('github_user', 'zzzqqq');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('No GitHub user named "zzzqqq" found.');
  });

  it('crossref returns top papers with authors and year', async () => {
    setFetch((url) => {
      expect(url).toContain('api.crossref.org/works?query=memory&rows=5');
      return jsonResponse({
        message: {
          items: [
            {
              title: ['Memory and the brain'],
              author: [{ given: 'Ada', family: 'Lovelace' }],
              published: { 'date-parts': [[2020, 5, 1]] },
              DOI: '10.1000/example',
            },
          ],
        },
      });
    });
    const result = await executeTool('crossref', 'memory');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Memory and the brain (2020) — Ada Lovelace');
    expect(result.output).toContain('https://doi.org/10.1000/example');
  });

  it('open_library returns top books with authors and year', async () => {
    setFetch((url) => {
      expect(url).toContain('openlibrary.org/search.json?q=Dune&limit=5');
      return jsonResponse({
        docs: [{ title: 'Dune', author_name: ['Frank Herbert'], first_publish_year: 1965 }],
      });
    });
    const result = await executeTool('open_library', 'Dune');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Dune — Frank Herbert (first published 1965)');
  });

  it('quotes returns a quote and its author', async () => {
    setFetch((url) => {
      expect(url).toBe('https://dummyjson.com/quotes/random');
      return jsonResponse({ id: 1, quote: 'Be yourself.', author: 'Oscar Wilde' });
    });
    const result = await executeTool('quotes', '');
    expect(result.ok).toBe(true);
    expect(result.output).toBe('"Be yourself." — Oscar Wilde');
  });

  it('trivia decodes entities and shows the answer', async () => {
    setFetch((url) => {
      expect(url).toBe('https://opentdb.com/api.php?amount=1&type=multiple');
      return jsonResponse({
        results: [
          {
            category: 'Science &amp; Nature',
            question: 'What is &quot;H2O&quot;?',
            correct_answer: 'Water',
            incorrect_answers: ['Fire', 'Earth', 'Air'],
          },
        ],
      });
    });
    const result = await executeTool('trivia', '');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Category: Science & Nature');
    expect(result.output).toContain('Question: What is "H2O"?');
    expect(result.output).toContain('Correct answer: Water');
    expect(result.output).toContain('Wrong options: Fire, Earth, Air.');
  });

  it('chuck_norris_joke returns the joke', async () => {
    setFetch((url) => {
      expect(url).toBe('https://api.chucknorris.io/jokes/random');
      return jsonResponse({ value: 'Chuck Norris can divide by zero.', categories: [] });
    });
    const result = await executeTool('chuck_norris_joke', '');
    expect(result.ok).toBe(true);
    expect(result.output).toBe('Chuck Norris can divide by zero.');
  });

  it('advice returns a piece of advice', async () => {
    setFetch((url) => {
      expect(url).toBe('https://api.adviceslip.com/advice');
      return jsonResponse({ slip: { id: 117, advice: 'Drink more water.' } });
    });
    const result = await executeTool('advice', '');
    expect(result.ok).toBe(true);
    expect(result.output).toBe('Advice #117: Drink more water.');
  });

  it('cat_fact returns the fact', async () => {
    setFetch((url) => {
      expect(url).toBe('https://catfact.ninja/fact');
      return jsonResponse({ fact: 'Cats sleep for 70% of their lives.', length: 34 });
    });
    const result = await executeTool('cat_fact', '');
    expect(result.ok).toBe(true);
    expect(result.output).toBe('Cats sleep for 70% of their lives.');
  });

  it('bored returns an activity with type and participants', async () => {
    setFetch((url) => {
      expect(url).toBe('https://www.boredapi.com/api/activity');
      return jsonResponse({ activity: 'Find a DIY to do', type: 'diy', participants: 1 });
    });
    const result = await executeTool('bored', '');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Activity: Find a DIY to do');
    expect(result.output).toContain('Type: diy.');
    expect(result.output).toContain('Participants: 1.');
  });

  it('age_predict returns predicted age and sample count', async () => {
    setFetch((url) => {
      expect(url).toBe('https://api.agify.io/?name=Michael');
      return jsonResponse({ name: 'Michael', age: 57, count: 311558 });
    });
    const result = await executeTool('age_predict', 'Michael');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Predicted age for "Michael": 57 years old');
    expect(result.output).toContain('311,558 records');
  });

  it('gender_predict returns predicted gender and probability', async () => {
    setFetch((url) => {
      expect(url).toBe('https://api.genderize.io/?name=Michael');
      return jsonResponse({ name: 'Michael', gender: 'male', probability: 0.99, count: 123456 });
    });
    const result = await executeTool('gender_predict', 'Michael');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Predicted gender for "Michael": male (99% probability)');
  });

  it('nationality_predict returns top countries with probabilities', async () => {
    setFetch((url) => {
      expect(url).toBe('https://api.nationalize.io/?name=Michael');
      return jsonResponse({
        name: 'Michael',
        country: [
          { country_id: 'US', probability: 0.27 },
          { country_id: 'DE', probability: 0.1 },
        ],
      });
    });
    const result = await executeTool('nationality_predict', 'Michael');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Predicted nationalities for "Michael":');
    expect(result.output).toContain('1. US — 27.0%');
    expect(result.output).toContain('2. DE — 10.0%');
  });

  it('random_user returns name, email, country and age', async () => {
    setFetch((url) => {
      expect(url).toBe('https://randomuser.me/api/?results=1');
      return jsonResponse({
        results: [
          {
            name: { first: 'Ekaterina', last: 'Perrin' },
            email: 'ekaterina@example.com',
            dob: { age: 34 },
            location: { country: 'Switzerland' },
          },
        ],
      });
    });
    const result = await executeTool('random_user', '');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Name: Ekaterina Perrin.');
    expect(result.output).toContain('Email: ekaterina@example.com.');
    expect(result.output).toContain('Country: Switzerland.');
    expect(result.output).toContain('Age: 34.');
  });

  it('crypto_price returns the USD price', async () => {
    setFetch((url) => {
      expect(url).toBe('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd');
      return jsonResponse({ bitcoin: { usd: 59752 } });
    });
    const result = await executeTool('crypto_price', 'bitcoin');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('bitcoin: $59,752 USD.');
  });

  it('earthquakes returns recent quakes with magnitude and place', async () => {
    setFetch((url) => {
      expect(url).toContain('earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&limit=5&orderby=time');
      return jsonResponse({
        features: [
          { properties: { mag: 4.2, place: '10 km E of Anza, CA', time: 1796174658000 } },
        ],
      });
    });
    const result = await executeTool('earthquakes', '');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('M4.2 — 10 km E of Anza, CA');
  });

  it('air_quality returns PM2.5, PM10 and US AQI', async () => {
    setFetch((url) => {
      expect(url).toContain('air-quality-api.open-meteo.com/v1/air-quality?latitude=39.74&longitude=-104.99');
      expect(url).toContain('current=pm2_5,pm10,us_aqi');
      return jsonResponse({ current: { time: '2026-12-01T18:00', pm2_5: 8.1, pm10: 12.4, us_aqi: 34 } });
    });
    const result = await executeTool('air_quality', '39.74,-104.99');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('PM2.5: 8.1 µg/m³.');
    expect(result.output).toContain('PM10: 12.4 µg/m³.');
    expect(result.output).toContain('US AQI: 34.');
  });

  it('geocode returns display name and coordinates', async () => {
    setFetch((url) => {
      expect(url).toContain('nominatim.openstreetmap.org/search?format=json&q=Denver&limit=1');
      return jsonResponse([{ display_name: 'Denver, Colorado, United States', lat: '39.7392364', lon: '-104.9848620' }]);
    });
    const result = await executeTool('geocode', 'Denver');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Denver, Colorado, United States');
    expect(result.output).toContain('Latitude: 39.7392364, longitude: -104.9848620.');
  });

  it('reverse_geocode returns the address for coordinates', async () => {
    setFetch((url) => {
      expect(url).toContain('nominatim.openstreetmap.org/reverse?format=json&lat=39.74&lon=-104.99');
      return jsonResponse({ display_name: 'Denver, Colorado, United States' });
    });
    const result = await executeTool('reverse_geocode', '39.74,-104.99');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Denver, Colorado, United States');
  });

  it('elevation returns metres', async () => {
    setFetch((url) => {
      expect(url).toBe('https://api.open-meteo.com/v1/elevation?latitude=39.74&longitude=-104.99');
      return jsonResponse({ elevation: [1597] });
    });
    const result = await executeTool('elevation', '39.74,-104.99');
    expect(result.ok).toBe(true);
    expect(result.output).toBe('Elevation at 39.74, -104.99: 1,597 m.');
  });

  it('dog_fact returns the fact', async () => {
    setFetch((url) => {
      expect(url).toBe('https://dogapi.dog/api/v2/facts');
      return jsonResponse({
        data: [{ attributes: { body: 'Dogs have an exceptional sense of smell.' } }],
      });
    });
    const result = await executeTool('dog_fact', '');
    expect(result.ok).toBe(true);
    expect(result.output).toBe('Dogs have an exceptional sense of smell.');
  });

  it('poetry returns title, author and lines', async () => {
    setFetch((url) => {
      expect(url).toBe('https://poetrydb.org/random/1');
      return jsonResponse([
        { title: 'The Road Not Taken', author: 'Robert Frost', lines: ['Two roads diverged in a yellow wood,', 'And sorry I could not travel both'] },
      ]);
    });
    const result = await executeTool('poetry', '');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('"The Road Not Taken" — Robert Frost');
    expect(result.output).toContain('Two roads diverged in a yellow wood,');
  });

  it('useless_fact returns the fact', async () => {
    setFetch((url) => {
      expect(url).toBe('https://uselessfacts.jsph.pl/api/v2/facts/random');
      return jsonResponse({ text: 'A person cannot taste food unless it is mixed with saliva.' });
    });
    const result = await executeTool('useless_fact', '');
    expect(result.ok).toBe(true);
    expect(result.output).toBe('A person cannot taste food unless it is mixed with saliva.');
  });

  it('registers all 33 reference tools', () => {
    expect(listTools().map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'dictionary',
        'word_related',
        'countries',
        'exchange_rates',
        'currency_convert',
        'holidays',
        'world_time',
        'sunrise_sunset',
        'iss_location',
        'hacker_news',
        'github_repo',
        'github_user',
        'crossref',
        'open_library',
        'quotes',
        'trivia',
        'chuck_norris_joke',
        'advice',
        'cat_fact',
        'bored',
        'age_predict',
        'gender_predict',
        'nationality_predict',
        'random_user',
        'crypto_price',
        'earthquakes',
        'air_quality',
        'geocode',
        'reverse_geocode',
        'elevation',
        'dog_fact',
        'poetry',
        'useless_fact',
      ]),
    );
  });
});
describe('text tools', () => {
  it('registers all eighteen text tools', () => {
    const names = listTools().map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'word_count',
        'char_count',
        'case_convert',
        'slugify',
        'reverse_text',
        'base64_encode',
        'base64_decode',
        'url_encode',
        'url_decode',
        'rot13',
        'sort_lines',
        'dedupe_lines',
        'reading_time',
        'lorem_ipsum',
        'random_password',
        'uuid_generate',
        'random_choice',
        'shuffle_list',
      ]),
    );
  });

  it('word_count counts words, characters, and lines', async () => {
    const result = await executeTool('word_count', 'The quick brown fox\njumps over');
    expect(result).toEqual({
      ok: true,
      output: '6 words, 30 characters, 2 lines.',
      tool: 'word_count',
    });
  });

  it('word_count rejects empty input', async () => {
    const result = await executeTool('word_count', '   ');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('word_count needs text');
  });

  it('char_count reports with and without spaces', async () => {
    const result = await executeTool('char_count', 'hello world');
    expect(result).toEqual({
      ok: true,
      output: '11 characters with spaces, 10 characters without spaces.',
      tool: 'char_count',
    });
  });

  it('case_convert handles upper, lower, title, and sentence', async () => {
    expect((await executeTool('case_convert', 'upper: hello world')).output).toBe('HELLO WORLD');
    expect((await executeTool('case_convert', 'lower: HELLO World')).output).toBe('hello world');
    expect((await executeTool('case_convert', 'title: hello brave new world')).output).toBe(
      'Hello Brave New World',
    );
    expect((await executeTool('case_convert', 'sentence: hello world. how are you?')).output).toBe(
      'Hello world. How are you?',
    );
  });

  it('case_convert rejects a missing mode or an unknown mode', async () => {
    const missing = await executeTool('case_convert', 'hello world');
    expect(missing.ok).toBe(false);
    expect(missing.output).toContain('case_convert needs a mode and text');
    const unknown = await executeTool('case_convert', 'shout: hello');
    expect(unknown.ok).toBe(false);
    expect(unknown.output).toContain('unknown mode "shout"');
  });

  it('slugify builds a clean lowercase hyphenated slug', async () => {
    const result = await executeTool('slugify', 'Hello, World! How are you?');
    expect(result).toEqual({ ok: true, output: 'hello-world-how-are-you', tool: 'slugify' });
  });

  it('slugify rejects text with no letters or numbers', async () => {
    const result = await executeTool('slugify', '!!! ???');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('slugify needs text with letters or numbers');
  });

  it('reverse_text reverses the input', async () => {
    const result = await executeTool('reverse_text', 'hello');
    expect(result).toEqual({ ok: true, output: 'olleh', tool: 'reverse_text' });
  });

  it('base64_encode and base64_decode round-trip, including unicode', async () => {
    const encoded = await executeTool('base64_encode', 'hello world');
    expect(encoded).toEqual({ ok: true, output: 'aGVsbG8gd29ybGQ=', tool: 'base64_encode' });
    const decoded = await executeTool('base64_decode', 'aGVsbG8gd29ybGQ=');
    expect(decoded).toEqual({ ok: true, output: 'hello world', tool: 'base64_decode' });
    const unicode = await executeTool('base64_encode', 'héllo 🌍');
    expect(unicode.ok).toBe(true);
    const back = await executeTool('base64_decode', unicode.output);
    expect(back.output).toBe('héllo 🌍');
  });

  it('base64_decode rejects invalid input', async () => {
    const badLength = await executeTool('base64_decode', 'abc');
    expect(badLength.ok).toBe(false);
    expect(badLength.output).toContain('length must be a multiple of 4');
    const badChars = await executeTool('base64_decode', 'aGVs*bG8');
    expect(badChars.ok).toBe(false);
    expect(badChars.output).toContain('invalid base64 characters');
  });

  it('url_encode and url_decode round-trip', async () => {
    const encoded = await executeTool('url_encode', 'hello world & friends');
    expect(encoded).toEqual({
      ok: true,
      output: 'hello%20world%20%26%20friends',
      tool: 'url_encode',
    });
    const decoded = await executeTool('url_decode', 'hello%20world%20%26%20friends');
    expect(decoded).toEqual({ ok: true, output: 'hello world & friends', tool: 'url_decode' });
  });

  it('url_decode rejects malformed input', async () => {
    const result = await executeTool('url_decode', '%E0%A4%A');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('malformed encoded text');
  });

  it('rot13 rotates letters and is its own inverse', async () => {
    const result = await executeTool('rot13', 'hello world');
    expect(result).toEqual({ ok: true, output: 'uryyb jbeyq', tool: 'rot13' });
    const back = await executeTool('rot13', 'uryyb jbeyq');
    expect(back.output).toBe('hello world');
  });

  it('sort_lines sorts alphabetically and drops blank lines', async () => {
    const result = await executeTool('sort_lines', 'banana\napple\n\ncherry');
    expect(result).toEqual({ ok: true, output: 'apple\nbanana\ncherry', tool: 'sort_lines' });
  });

  it('dedupe_lines removes duplicates and keeps order', async () => {
    const result = await executeTool('dedupe_lines', 'apple\nbanana\napple\ncherry\nbanana');
    expect(result).toEqual({
      ok: true,
      output: 'apple\nbanana\ncherry',
      tool: 'dedupe_lines',
    });
  });

  it('reading_time reports word count and minutes at 200 wpm', async () => {
    const words = Array(400).fill('word').join(' ');
    const result = await executeTool('reading_time', words);
    expect(result.ok).toBe(true);
    expect(result.output).toContain('400 words');
    expect(result.output).toContain('about 2.0 minutes');
  });

  it('lorem_ipsum returns the requested number of paragraphs', async () => {
    const one = await executeTool('lorem_ipsum', '1');
    expect(one.ok).toBe(true);
    expect(one.output.startsWith('Lorem ipsum dolor sit amet')).toBe(true);
    const two = await executeTool('lorem_ipsum', '2');
    expect(two.ok).toBe(true);
    expect(two.output.split('\n\n')).toHaveLength(2);
    expect(two.output).toContain('Sed ut perspiciatis unde omnis iste natus error');
  });

  it('lorem_ipsum rejects a bad paragraph count', async () => {
    const result = await executeTool('lorem_ipsum', '0');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('paragraph count from 1 to 10');
    const notANumber = await executeTool('lorem_ipsum', 'many');
    expect(notANumber.ok).toBe(false);
  });

  it('random_password returns a password of the requested length', async () => {
    const result = await executeTool('random_password', '16');
    expect(result.ok).toBe(true);
    expect(result.output).toHaveLength(16);
    expect(result.output).toMatch(/^[A-Za-z0-9!@#$%^&*+\-=\[\]{};:,.<>?]+$/);
    expect(result.output).toMatch(/[A-Za-z]/);
    expect(result.output).toMatch(/[0-9]/);
    const other = await executeTool('random_password', '16');
    expect(other.output).not.toBe(result.output);
  });

  it('random_password defaults to 16 and enforces its bounds', async () => {
    const result = await executeTool('random_password', '');
    expect(result.ok).toBe(true);
    expect(result.output).toHaveLength(16);
    const tooShort = await executeTool('random_password', '3');
    expect(tooShort.ok).toBe(false);
    expect(tooShort.output).toContain('length from 4 to 128');
  });

  it('uuid_generate returns a well-formed v4 UUID', async () => {
    const result = await executeTool('uuid_generate', '');
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const other = await executeTool('uuid_generate', 'ignored args');
    expect(other.output).not.toBe(result.output);
  });

  it('random_choice picks one of the given options', async () => {
    const result = await executeTool('random_choice', 'pizza, tacos, sushi');
    expect(result.ok).toBe(true);
    expect(['pizza', 'tacos', 'sushi']).toContain(result.output);
  });

  it('random_choice rejects an empty list', async () => {
    const result = await executeTool('random_choice', ' , ');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('random_choice needs a comma-separated list');
  });

  it('shuffle_list returns the same items in a shuffled order', async () => {
    const result = await executeTool('shuffle_list', 'red, green, blue, yellow');
    expect(result.ok).toBe(true);
    const items = result.output.split(', ');
    expect(items).toHaveLength(4);
    expect([...items].sort()).toEqual(['blue', 'green', 'red', 'yellow']);
  });

  it('shuffle_list rejects a single item', async () => {
    const result = await executeTool('shuffle_list', 'only-one');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('at least two items');
  });
});
describe('math tools', () => {
  it('registers all sixteen math tools', () => {
    expect(listTools().map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'percentage',
        'tip_calculator',
        'loan_payment',
        'compound_interest',
        'bmi',
        'unit_length',
        'unit_weight',
        'unit_temperature',
        'unit_volume',
        'unit_speed',
        'unit_data',
        'unit_area',
        'prime_check',
        'gcd_lcm',
        'statistics',
        'roman_numerals',
      ]),
    );
  });

  it('percentage works out a percent of a number', async () => {
    const result = await executeTool('percentage', '20% of 150');
    expect(result).toEqual({ ok: true, output: '20% of 150 = 30', tool: 'percentage' });
  });

  it('percentage works out a number as a percent', async () => {
    const result = await executeTool('percentage', '30 of 200 as percent');
    expect(result).toEqual({
      ok: true,
      output: '30 of 200 as percent = 15%',
      tool: 'percentage',
    });
  });

  it('percentage rejects anything else', async () => {
    const result = await executeTool('percentage', 'twenty percent');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('percentage expects "20% of 150"');
  });

  it('tip_calculator works out tip and total', async () => {
    const result = await executeTool('tip_calculator', '60 20');
    expect(result).toEqual({
      ok: true,
      output: 'Bill $60.00, tip 20%: tip $12.00, total $72.00',
      tool: 'tip_calculator',
    });
  });

  it('tip_calculator splits the total between people', async () => {
    const result = await executeTool('tip_calculator', '60 20 3');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('tip $12.00, total $72.00');
    expect(result.output).toContain('3 people: $24.00 each');
  });

  it('tip_calculator rejects a missing tip percent', async () => {
    const result = await executeTool('tip_calculator', '60');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('tip_calculator needs "bill tip-percent"');
  });

  it('loan_payment computes the monthly payment', async () => {
    const result = await executeTool('loan_payment', '200000 6.5 30');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('monthly payment $1,264.14');
    expect(result.output).toContain('360 payments');
  });

  it('loan_payment rejects a missing term', async () => {
    const result = await executeTool('loan_payment', '200000 6.5');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('loan_payment expects 3 value(s)');
  });

  it('compound_interest returns the final amount and interest earned', async () => {
    const result = await executeTool('compound_interest', '1000 5 10');
    expect(result).toEqual({
      ok: true,
      output:
        '$1,000.00 at 5% compounded annually for 10 years: final amount $1,628.89, interest earned $628.89',
      tool: 'compound_interest',
    });
  });

  it('compound_interest rejects a negative rate', async () => {
    const result = await executeTool('compound_interest', '1000 -5 10');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('annual rate of 0 or more');
  });

  it('bmi returns the index and category', async () => {
    const result = await executeTool('bmi', '70 1.75');
    expect(result).toEqual({
      ok: true,
      output: 'BMI 22.86 (normal) for 70 kg at 1.75 m',
      tool: 'bmi',
    });
  });

  it('bmi rejects a zero height', async () => {
    const result = await executeTool('bmi', '70 0');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('height above 0 metres');
  });

  it('unit_length converts kilometres to miles', async () => {
    const result = await executeTool('unit_length', '10 km to mi');
    expect(result).toEqual({ ok: true, output: '10 km = 6.213712 mi', tool: 'unit_length' });
  });

  it('unit_length rejects an unknown unit', async () => {
    const result = await executeTool('unit_length', '10 km to parsecs');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('does not know the unit "parsecs"');
  });

  it('unit_weight converts kilograms to pounds', async () => {
    const result = await executeTool('unit_weight', '5 kg to lb');
    expect(result).toEqual({ ok: true, output: '5 kg = 11.023113 lb', tool: 'unit_weight' });
  });

  it('unit_temperature converts Celsius to Fahrenheit', async () => {
    const result = await executeTool('unit_temperature', '100 C to F');
    expect(result).toEqual({
      ok: true,
      output: '100 C = 212 F',
      tool: 'unit_temperature',
    });
  });

  it('unit_temperature converts Fahrenheit to Celsius', async () => {
    const result = await executeTool('unit_temperature', '32 F to C');
    expect(result).toEqual({ ok: true, output: '32 F = 0 C', tool: 'unit_temperature' });
  });

  it('unit_temperature rejects an unknown unit', async () => {
    const result = await executeTool('unit_temperature', '100 C to R');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('does not know the unit "R"');
  });

  it('unit_volume converts litres to millilitres', async () => {
    const result = await executeTool('unit_volume', '2 l to ml');
    expect(result).toEqual({ ok: true, output: '2 l = 2000 ml', tool: 'unit_volume' });
  });

  it('unit_speed converts mph to kmh', async () => {
    const result = await executeTool('unit_speed', '60 mph to kmh');
    expect(result).toEqual({
      ok: true,
      output: '60 mph = 96.56064 kmh',
      tool: 'unit_speed',
    });
  });

  it('unit_data converts megabytes to gigabytes (base 1024)', async () => {
    const result = await executeTool('unit_data', '2048 MB to GB');
    expect(result).toEqual({ ok: true, output: '2048 MB = 2 GB', tool: 'unit_data' });
  });

  it('unit_area converts square metres to square feet', async () => {
    const result = await executeTool('unit_area', '100 m2 to ft2');
    expect(result).toEqual({
      ok: true,
      output: '100 m2 = 1076.391042 ft2',
      tool: 'unit_area',
    });
  });

  it('unit_area rejects a malformed conversion', async () => {
    const result = await executeTool('unit_area', '100 m2');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('expects a value, a from-unit, "to", and a to-unit');
  });

  it('prime_check confirms a prime', async () => {
    const result = await executeTool('prime_check', '97');
    expect(result).toEqual({ ok: true, output: '97 is prime.', tool: 'prime_check' });
  });

  it('prime_check names a divisor for a composite', async () => {
    const result = await executeTool('prime_check', '100');
    expect(result).toEqual({
      ok: true,
      output: '100 is not prime (divisible by 2).',
      tool: 'prime_check',
    });
  });

  it('prime_check rejects numbers above one trillion', async () => {
    const result = await executeTool('prime_check', '1000000000001');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('only handles integers up to 1000000000000');
  });

  it('prime_check rejects non-integers', async () => {
    const result = await executeTool('prime_check', '9.7');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('needs a whole number');
  });

  it('gcd_lcm returns the GCD and LCM', async () => {
    const result = await executeTool('gcd_lcm', '12 18');
    expect(result).toEqual({
      ok: true,
      output: 'GCD of 12 and 18 is 6; LCM is 36',
      tool: 'gcd_lcm',
    });
  });

  it('gcd_lcm rejects non-integers', async () => {
    const result = await executeTool('gcd_lcm', '12.5 18');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('needs two whole numbers');
  });

  it('statistics returns count, mean, median, mode, min, and max', async () => {
    const result = await executeTool('statistics', '1, 2, 2, 3, 4');
    expect(result).toEqual({
      ok: true,
      output: 'count 5, mean 2.4, median 2, mode 2, min 1, max 4',
      tool: 'statistics',
    });
  });

  it('statistics reports no mode when every value appears once', async () => {
    const result = await executeTool('statistics', '1, 2, 3');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('mode none');
    expect(result.output).toContain('mean 2, median 2');
  });

  it('statistics rejects a non-number in the list', async () => {
    const result = await executeTool('statistics', '1, two, 3');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('not a number');
  });

  it('roman_numerals converts a number to Roman', async () => {
    const result = await executeTool('roman_numerals', '42');
    expect(result).toEqual({ ok: true, output: '42 = XLII', tool: 'roman_numerals' });
  });

  it('roman_numerals converts a Roman numeral to decimal', async () => {
    const result = await executeTool('roman_numerals', 'XLII');
    expect(result).toEqual({ ok: true, output: 'XLII = 42', tool: 'roman_numerals' });
  });

  it('roman_numerals rejects a number above 3999', async () => {
    const result = await executeTool('roman_numerals', '4000');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('from 1 to 3999');
  });

  it('roman_numerals rejects an invalid Roman numeral', async () => {
    const result = await executeTool('roman_numerals', 'IIII');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('does not recognise "IIII"');
  });
});
describe('datetime tools', () => {
  it('current_time returns UTC and local ISO strings', async () => {
    const result = await executeTool('current_time', '');
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/^Current time:\nUTC: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\nLocal: /);
  });

  it('unix_timestamp returns now when empty', async () => {
    const before = Math.floor(Date.now() / 1000);
    const result = await executeTool('unix_timestamp', '');
    const after = Math.floor(Date.now() / 1000);
    expect(result.ok).toBe(true);
    const seconds = Number(result.output.match(/timestamp: (\d+) seconds/)?.[1]);
    expect(seconds).toBeGreaterThanOrEqual(before);
    expect(seconds).toBeLessThanOrEqual(after);
  });

  it('unix_timestamp converts an ISO date', async () => {
    const result = await executeTool('unix_timestamp', '2026-01-01T00:00:00Z');
    expect(result).toEqual({
      ok: true,
      output: 'Unix timestamp for 2026-01-01T00:00:00Z: 1767225600 seconds.',
      tool: 'unix_timestamp',
    });
  });

  it('unix_timestamp rejects garbage', async () => {
    const result = await executeTool('unix_timestamp', 'not-a-date');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('could not understand');
  });

  it('date_convert turns a unix timestamp into an ISO date', async () => {
    const result = await executeTool('date_convert', '1767225600');
    expect(result).toEqual({
      ok: true,
      output: '1767225600 seconds is 2026-01-01T00:00:00.000Z (UTC).',
      tool: 'date_convert',
    });
  });

  it('date_convert turns an ISO date into a unix timestamp', async () => {
    const result = await executeTool('date_convert', '2026-01-01T00:00:00Z');
    expect(result).toEqual({
      ok: true,
      output: '2026-01-01T00:00:00Z is unix timestamp 1767225600 seconds.',
      tool: 'date_convert',
    });
  });

  it('date_convert rejects empty args', async () => {
    const result = await executeTool('date_convert', '');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('date_convert needs');
  });

  it('date_diff counts days, hours and minutes between dates', async () => {
    const result = await executeTool('date_diff', '2026-01-01 to 2026-12-01');
    expect(result).toEqual({
      ok: true,
      output:
        'From 2026-01-01 to 2026-12-01: 334 days, 0 hours, 0 minutes (8016 hours, 480960 minutes total).',
      tool: 'date_diff',
    });
  });

  it('date_diff rejects a missing "to"', async () => {
    const result = await executeTool('date_diff', '2026-01-01');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('date_diff needs two dates');
  });

  it('date_diff rejects an impossible date', async () => {
    const result = await executeTool('date_diff', '2026-02-30 to 2026-03-01');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('not a real calendar date');
  });

  it('date_add adds days', async () => {
    const result = await executeTool('date_add', '2026-01-01 + 30 days');
    expect(result).toEqual({
      ok: true,
      output: '2026-01-01 + 30 days = 2026-01-31 (2026-01-31 00:00:00 UTC).',
      tool: 'date_add',
    });
  });

  it('date_add adds weeks, months and years', async () => {
    expect((await executeTool('date_add', '2026-01-01 + 2 weeks')).output).toContain(
      '= 2026-01-15',
    );
    expect((await executeTool('date_add', '2026-01-01 + 1 month')).output).toContain(
      '= 2026-02-01',
    );
    expect((await executeTool('date_add', '2026-01-01 + 1 year')).output).toContain(
      '= 2027-01-01',
    );
  });

  it('date_add rejects a bad shape', async () => {
    const result = await executeTool('date_add', '2026-01-01 plus 30');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('date_add needs a date plus an amount');
  });

  it('day_of_week names the weekday', async () => {
    const result = await executeTool('day_of_week', '2026-01-01');
    expect(result).toEqual({
      ok: true,
      output: '2026-01-01 is a Thursday.',
      tool: 'day_of_week',
    });
  });

  it('day_of_week rejects garbage', async () => {
    const result = await executeTool('day_of_week', 'yesterday');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('could not understand');
  });

  it('age_calculator reports years and days lived', async () => {
    const now = new Date();
    let expectedYears = now.getUTCFullYear() - 1990;
    if (
      now.getUTCMonth() < 5 ||
      (now.getUTCMonth() === 5 && now.getUTCDate() < 15)
    ) {
      expectedYears -= 1;
    }
    const result = await executeTool('age_calculator', '1990-06-15');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Born 1990-06-15:');
    expect(result.output).toContain(`${expectedYears} years old`);
    expect(result.output).toContain('days lived');
  });

  it('age_calculator rejects a future birthdate', async () => {
    const result = await executeTool('age_calculator', '2999-01-01');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('is in the future');
  });

  it('countdown counts down to a far-future date', async () => {
    const result = await executeTool('countdown', '2100-01-01');
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/^Until 2100-01-01: \d+ days?, \d+ hours?, \d+ minutes?\.$/);
  });

  it('countdown says so for a past date', async () => {
    const result = await executeTool('countdown', '2000-01-01');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('2000-01-01 has already passed');
  });

  it('week_number returns the ISO week', async () => {
    const result = await executeTool('week_number', '2026-01-01');
    expect(result).toEqual({
      ok: true,
      output: '2026-01-01 falls in ISO week 1 of 2026.',
      tool: 'week_number',
    });
  });

  it('week_number puts 2025-12-29 in week 1 of 2026', async () => {
    const result = await executeTool('week_number', '2025-12-29');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('ISO week 1 of 2026');
  });

  it('week_number defaults to today when empty', async () => {
    const result = await executeTool('week_number', '');
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/falls in ISO week \d+ of \d{4}\.$/);
  });

  it('business_days counts weekdays in January 2026', async () => {
    const result = await executeTool('business_days', '2026-01-01 to 2026-01-31');
    expect(result).toEqual({
      ok: true,
      output:
        'From 2026-01-01 to 2026-01-31: 22 business days (Monday to Friday) out of 31 calendar days.',
      tool: 'business_days',
    });
  });

  it('business_days rejects a reversed range', async () => {
    const result = await executeTool('business_days', '2026-01-31 to 2026-01-01');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('end date must be after the start date');
  });

  it('moon_phase reports a new moon on 2000-01-06', async () => {
    const result = await executeTool('moon_phase', '2000-01-06');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('New Moon');
    expect(result.output).toMatch(/0\.\d% illuminated/);
  });

  it('moon_phase reports a full moon on 2000-01-21', async () => {
    const result = await executeTool('moon_phase', '2000-01-21');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Full Moon');
    expect(result.output).toMatch(/9\d\.\d% illuminated/);
  });

  it('moon_phase defaults to today when empty', async () => {
    const result = await executeTool('moon_phase', '');
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/Moon on \d{4}-\d{2}-\d{2}: .+, \d+\.\d% illuminated/);
  });

  it('timezone_convert shifts Denver noon to UTC', async () => {
    const result = await executeTool(
      'timezone_convert',
      '2026-01-01T12:00:00 America/Denver to UTC',
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain('2026-01-01 19:00:00 UTC');
  });

  it('timezone_convert shifts UTC to New York', async () => {
    const result = await executeTool(
      'timezone_convert',
      '2026-07-01T12:00:00 UTC to America/New_York',
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain('2026-07-01 08:00:00');
  });

  it('timezone_convert rejects an unknown zone', async () => {
    const result = await executeTool(
      'timezone_convert',
      '2026-01-01T12:00:00 America/Nowhere to UTC',
    );
    expect(result.ok).toBe(false);
    expect(result.output).toContain('not a known time zone name');
  });

  it('timezone_convert rejects a bad shape', async () => {
    const result = await executeTool('timezone_convert', '2026-01-01 America/Denver');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('timezone_convert needs a datetime');
  });
});
describe('encoding tools', () => {
  it('sha256 hashes hello', async () => {
    const result = await executeTool('sha256', 'hello');
    expect(result.ok).toBe(true);
    expect(result.output).toContain(
      '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
    );
  });

  it('sha256 rejects empty input', async () => {
    const result = await executeTool('sha256', '');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('sha256 needs input text');
  });

  it('sha512 hashes hello', async () => {
    const result = await executeTool('sha512', 'hello');
    expect(result.ok).toBe(true);
    expect(result.output).toContain(
      '9b71d224bd62f3785d96d46ad3ea3d73319bfbc2890caadae2dff72519673ca72323c3d99ba5c11d7c7acc6e14b8c5da0c4663475c2e5c3adef46f73bcdec043',
    );
  });

  it('sha512 rejects empty input', async () => {
    const result = await executeTool('sha512', '   ');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('sha512 needs input text');
  });

  it('sha1 hashes hello', async () => {
    const result = await executeTool('sha1', 'hello');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d');
  });

  it('sha1 rejects empty input', async () => {
    const result = await executeTool('sha1', '');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('sha1 needs input text');
  });

  it('hex_encode encodes hello', async () => {
    const result = await executeTool('hex_encode', 'hello');
    expect(result).toEqual({ ok: true, output: '68656c6c6f', tool: 'hex_encode' });
  });

  it('hex_encode rejects empty input', async () => {
    const result = await executeTool('hex_encode', '');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('hex_encode needs input text');
  });

  it('hex_decode decodes back to hello', async () => {
    const result = await executeTool('hex_decode', '68656c6c6f');
    expect(result).toEqual({ ok: true, output: 'hello', tool: 'hex_decode' });
  });

  it('hex_decode rejects odd-length input', async () => {
    const result = await executeTool('hex_decode', '686');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('even-length');
  });

  it('hex_decode rejects non-hex characters', async () => {
    const result = await executeTool('hex_decode', '68656c6c6z');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('only hex characters');
  });

  it('json_pretty pretty-prints with 2 spaces', async () => {
    const result = await executeTool('json_pretty', '{"a":1,"b":[2,3]}');
    expect(result).toEqual({
      ok: true,
      output: '{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}',
      tool: 'json_pretty',
    });
  });

  it('json_pretty reports the parse error on invalid JSON', async () => {
    const result = await executeTool('json_pretty', '{"a":}');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('json_pretty: invalid JSON');
  });

  it('json_validate accepts valid JSON', async () => {
    const result = await executeTool('json_validate', '{"a":1}');
    expect(result).toEqual({ ok: true, output: 'Valid JSON', tool: 'json_validate' });
  });

  it('json_validate reports invalid JSON without failing the tool call', async () => {
    const result = await executeTool('json_validate', '{"a":}');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('Invalid JSON');
  });

  it('json_validate rejects empty input', async () => {
    const result = await executeTool('json_validate', '');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('json_validate needs input text');
  });

  it('json_minify removes extra whitespace', async () => {
    const result = await executeTool('json_minify', '{ "a": 1, "b": [ 2, 3 ] }');
    expect(result).toEqual({ ok: true, output: '{"a":1,"b":[2,3]}', tool: 'json_minify' });
  });

  it('json_minify reports the parse error on invalid JSON', async () => {
    const result = await executeTool('json_minify', 'not json');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('json_minify: invalid JSON');
  });

  it('html_escape escapes all five characters', async () => {
    const result = await executeTool('html_escape', `<a href="x">'hi' & bye</a>`);
    expect(result).toEqual({
      ok: true,
      output: '&lt;a href=&quot;x&quot;&gt;&#39;hi&#39; &amp; bye&lt;/a&gt;',
      tool: 'html_escape',
    });
  });

  it('html_escape rejects empty input', async () => {
    const result = await executeTool('html_escape', '');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('html_escape needs input text');
  });

  it('html_unescape restores the original text', async () => {
    const result = await executeTool(
      'html_unescape',
      '&lt;a href=&quot;x&quot;&gt;&#39;hi&#39; &amp; bye&lt;/a&gt;',
    );
    expect(result).toEqual({
      ok: true,
      output: `<a href="x">'hi' & bye</a>`,
      tool: 'html_unescape',
    });
  });

  it('html_unescape rejects empty input', async () => {
    const result = await executeTool('html_unescape', '');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('html_unescape needs input text');
  });

  it('color_convert turns hex into rgb', async () => {
    const result = await executeTool('color_convert', '#ff5733');
    expect(result).toEqual({
      ok: true,
      output: '#ff5733 = rgb(255, 87, 51)',
      tool: 'color_convert',
    });
  });

  it('color_convert turns rgb into hex', async () => {
    const result = await executeTool('color_convert', 'rgb(255, 87, 51)');
    expect(result).toEqual({
      ok: true,
      output: 'rgb(255, 87, 51) = #ff5733',
      tool: 'color_convert',
    });
  });

  it('color_convert rejects a bad color', async () => {
    const result = await executeTool('color_convert', 'banana');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('color_convert needs a hex color');
  });

  it('color_contrast rates black on white at 21:1 and passing AA', async () => {
    const result = await executeTool('color_contrast', '#000000 #ffffff');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('21.00:1');
    expect(result.output).toContain('Passes WCAG AA');
  });

  it('color_contrast fails a low-contrast pair', async () => {
    const result = await executeTool('color_contrast', '#cccccc #ffffff');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('1.61:1');
    expect(result.output).toContain('Fails WCAG AA');
  });

  it('color_contrast rejects a single color', async () => {
    const result = await executeTool('color_contrast', '#000000');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('color_contrast needs two hex colors');
  });

  it('csv_to_json converts rows with quoted commas', async () => {
    const result = await executeTool(
      'csv_to_json',
      'name,age,note\nAda,36,"likes tea, and cake"\nBob,41,plain',
    );
    expect(result.ok).toBe(true);
    expect(JSON.parse(result.output)).toEqual([
      { name: 'Ada', age: '36', note: 'likes tea, and cake' },
      { name: 'Bob', age: '41', note: 'plain' },
    ]);
  });

  it('csv_to_json rejects empty input', async () => {
    const result = await executeTool('csv_to_json', '');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('csv_to_json needs input text');
  });

  it('encoding tools are all registered', () => {
    expect(listTools().map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'sha256',
        'sha512',
        'sha1',
        'hex_encode',
        'hex_decode',
        'json_pretty',
        'json_validate',
        'json_minify',
        'html_escape',
        'html_unescape',
        'color_convert',
        'color_contrast',
        'csv_to_json',
      ]),
    );
  });
});
/* Random tools — property-based tests: random results assert shape, range
 * and membership, never exact values. */

describe('dice_roll', () => {
  it('rolls 2d6 and reports each roll plus the total', async () => {
    const result = await executeTool('dice_roll', '2d6');
    expect(result.ok).toBe(true);
    expect(result.tool).toBe('dice_roll');
    const match = /^Rolled 2d6: (\d+), (\d+) \(total (\d+)\)$/.exec(result.output);
    expect(match).not.toBeNull();
    const [, a, b, total] = match as unknown as [string, string, string, string];
    const rolls = [Number(a), Number(b)];
    expect(rolls.every((r) => r >= 1 && r <= 6)).toBe(true);
    expect(Number(total)).toBe(rolls[0] + rolls[1]);
  });

  it('rolls a single d20 within range', async () => {
    const result = await executeTool('dice_roll', '1d20');
    expect(result.ok).toBe(true);
    const match = /^Rolled 1d20: (\d+) \(total (\d+)\)$/.exec(result.output);
    expect(match).not.toBeNull();
    const roll = Number((match as unknown as [string, string, string])[1]);
    expect(roll).toBeGreaterThanOrEqual(1);
    expect(roll).toBeLessThanOrEqual(20);
  });

  it('rejects bad dice notation', async () => {
    const result = await executeTool('dice_roll', 'banana');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('dice_roll needs dice in NdM form');
    expect(result.output).toContain('2d6');
  });

  it('rejects zero dice', async () => {
    const result = await executeTool('dice_roll', '0d6');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('dice_roll needs 1 to 100 dice');
  });
});

describe('coin_flip', () => {
  it('returns heads or tails', async () => {
    const result = await executeTool('coin_flip', '');
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/^Coin flip: (heads|tails)$/);
  });

  it('ignores arguments', async () => {
    const result = await executeTool('coin_flip', 'anything at all');
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/^Coin flip: (heads|tails)$/);
  });
});

describe('random_number', () => {
  it('returns an integer inside the range, inclusive', async () => {
    for (let i = 0; i < 10; i++) {
      const result = await executeTool('random_number', '1-100');
      expect(result.ok).toBe(true);
      const match = /^Random number between 1 and 100: (-?\d+)$/.exec(result.output);
      expect(match).not.toBeNull();
      const value = Number((match as unknown as [string, string])[1]);
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(1);
      expect(value).toBeLessThanOrEqual(100);
    }
  });

  it('handles a single-value range', async () => {
    const result = await executeTool('random_number', '7-7');
    expect(result).toEqual({
      ok: true,
      output: 'Random number between 7 and 7: 7',
      tool: 'random_number',
    });
  });

  it('rejects a reversed range', async () => {
    const result = await executeTool('random_number', '100-1');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('random_number needs the minimum first');
  });

  it('rejects non-range input', async () => {
    const result = await executeTool('random_number', 'lots');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('random_number needs a min-max range');
    expect(result.output).toContain('1-100');
  });
});

describe('random_color', () => {
  it('returns a hex color with matching rgb values', async () => {
    const result = await executeTool('random_color', '');
    expect(result.ok).toBe(true);
    const match = /^Random color: (#[0-9a-f]{6}) \(rgb (\d+), (\d+), (\d+)\)$/.exec(result.output);
    expect(match).not.toBeNull();
    const [, hex, r, g, b] = match as unknown as [string, string, string, string, string];
    expect(parseInt(hex.slice(1, 3), 16)).toBe(Number(r));
    expect(parseInt(hex.slice(3, 5), 16)).toBe(Number(g));
    expect(parseInt(hex.slice(5, 7), 16)).toBe(Number(b));
  });
});

describe('random_date', () => {
  it('returns a date inside the range', async () => {
    const result = await executeTool('random_date', '2026-01-01 to 2026-12-31');
    expect(result.ok).toBe(true);
    const match = /^Random date between 2026-01-01 and 2026-12-31: (\d{4}-\d{2}-\d{2}) \((\w+)\)$/.exec(
      result.output,
    );
    expect(match).not.toBeNull();
    const picked = (match as unknown as [string, string, string])[1];
    expect(picked >= '2026-01-01' && picked <= '2026-12-31').toBe(true);
  });

  it('handles a single-day range', async () => {
    const result = await executeTool('random_date', '2026-06-15 to 2026-06-15');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('2026-06-15');
  });

  it('rejects a malformed range', async () => {
    const result = await executeTool('random_date', 'sometime in June');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('random_date needs a date range');
    expect(result.output).toContain('2026-01-01 to 2026-12-31');
  });

  it('rejects an impossible date', async () => {
    const result = await executeTool('random_date', '2026-02-30 to 2026-12-31');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('random_date needs real dates');
  });

  it('rejects a reversed range', async () => {
    const result = await executeTool('random_date', '2026-12-31 to 2026-01-01');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('random_date needs the earlier date first');
  });
});

describe('random_word', () => {
  it('returns a non-empty lowercase word', async () => {
    const result = await executeTool('random_word', '');
    expect(result.ok).toBe(true);
    const match = /^Random word: ([a-z]+)$/.exec(result.output);
    expect(match).not.toBeNull();
    expect((match as unknown as [string, string])[1].length).toBeGreaterThan(0);
  });
});

describe('random_hex', () => {
  it('returns 8 bytes as 16 hex chars by default', async () => {
    const result = await executeTool('random_hex', '');
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/^Random hex \(8 bytes\): [0-9a-f]{16}$/);
  });

  it('returns the requested byte count as hex', async () => {
    const result = await executeTool('random_hex', '4');
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/^Random hex \(4 bytes\): [0-9a-f]{8}$/);
  });

  it('uses the singular for one byte', async () => {
    const result = await executeTool('random_hex', '1');
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/^Random hex \(1 byte\): [0-9a-f]{2}$/);
  });

  it('rejects a non-numeric byte count', async () => {
    const result = await executeTool('random_hex', 'lots');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('random_hex needs a byte count');
  });

  it('rejects zero bytes', async () => {
    const result = await executeTool('random_hex', '0');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('random_hex needs a byte count from 1 to 128');
  });
});

describe('random tools inventory', () => {
  it('registers all seven random tools', () => {
    expect(listTools().map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'dice_roll',
        'coin_flip',
        'random_number',
        'random_color',
        'random_date',
        'random_word',
        'random_hex',
      ]),
    );
  });
});

describe('tool registry size', () => {
  it('holds at least 100 real tools, all uniquely named', () => {
    const names = listTools().map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBeGreaterThanOrEqual(100);
  });
});
