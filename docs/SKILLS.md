# Skills — the two vocabularies, and the bridge between them

Teamz has **two** skill vocabularies. They were built for different jobs and,
until this change, nothing joined them. That gap was a real defect, not a
cosmetic one. This note records both, the defect, and the fix.

## 1. The template registry — `src/data/templates/skills.ts`

- **135 skills**, keyed `category.id` — e.g. `engineering.code-review`,
  `research.fact-checking`, `creative.editing`.
- 15 categories, one per template tab.
- This is the vocabulary the **creation wizard**, the **SkillPicker**, the
  **15 bundles** (`bundles.ts`) and the **prompt composer**
  (`lib/agentPrompt.ts`) all speak.
- Bundles are release-gated: `src/data/library/bundleReleases.ts`` holds a
  fingerprint per bundle and `skillLibrary.test.ts` fails if a bundle or one
  of its skills changes without a new release entry. **Do not edit this
  registry to make another vocabulary fit** — you would break the release
  gate for a reason that has nothing to do with the library.

## 2. The fleet catalog — `skills-catalog.json`

- **53 skills**, keyed by a **bare name** — e.g. `code-review`,
  `orchestration`, `memory-curation`.
- `scripts/assign-skills-permissions.mjs` writes these onto the **107 roster
  agents** (the four roster files), and the runner endpoint renders the top
  skills by level into the agent's system message.
- This is the vocabulary the **fleet** speaks. It is deliberately smaller and
  flatter: a fleet agent's skills are a short, ranked list, not a catalogue.

## 3. The defect

The two key sets are **completely disjoint** — no `category.id` key is also a
bare catalog key. Nothing translated between them, so:

- `getSkillByKey('code-review')` **threw**. Every roster agent's skills fell
  through to a name-only fallback in `AgentSettings.tsx`.
- Opening **Agent settings** on a roster agent and pressing **Save** silently
  replaced each skill's real label with a title-cased guess and **dropped its
  description**.
- **"Add skill guidance to system prompt"** appended bare names with no
  guidance — the opposite of what the button promises.
- The **SkillPicker** could not show a roster agent's own skills as selected,
  because none of their keys exist in the registry it renders. An agent's
  real skills were invisible in the one place you go to edit them.

This is the same class of failure the project already names: a claim that
looks done (skills are non-empty) while the thing behind it is hollow (the
skills carry no guidance and cannot be edited without losing what they had).

## 4. The fix — `src/data/templates/fleetSkills.ts`

One module that knows **both** vocabularies and never invents a skill:

- `FLEET_SKILLS` — the 53 catalog skills, copied **verbatim** from
  `skills-catalog.json` (key, label, description).
- `resolveSkillKey(key)` — resolves a key from **either** vocabulary and
  reports where it came from: `'registry'`, `'fleet'`, or `'unknown'. An
  unknown key still gets a title-cased name, but it is labelled `unknown`
  rather than passed off as a real skill.
- `isFleetSkillKey` / `getFleetSkill` — the small helpers.

Wired in at the two places that were degrading:

- `AgentSettings.tsx` — `agentSkillsFromKeys` and
  `skillGuidanceFromAgentSkills` now use `resolveSkillKey`, so a roster
  agent's skills keep their real label **and** their real description, and
  "Add skill guidance" appends real guidance.
- `SkillPicker.tsx` — selected keys that are fleet keys are shown in their
  own **Fleet skills** list, with their real description, removable
  individually. An agent's skills are never invisible again.

## 5. The guard — `fleetSkills.test.ts`

Seven tests, and the important one is the first: `FLEET_SKILLS` must mirror
`skills-catalog.json` **exactly** — same keys, same order, same labels, same
descriptions. If the catalog gains, loses or rewords a skill, the test fails
until `fleetSkills.ts` is regenerated. The bridge is a copy, so it is held to
being a *faithful* copy.

The suite also asserts that every one of the 107 roster agents' skill keys
resolves with real guidance — the exact property that was broken.

## 6. Regenerating the bridge

`fleetSkills.ts` is generated from `skills-catalog.json`. To regenerate after
a catalog change, rebuild the `FLEET_SKILLS` array from the JSON (one
`{ key, label, description }` row per catalog entry, in catalog order) and
run `npx vitest run src/data/templates/fleetSkills.test.ts`. The test is the
check; there is no separate generator script to keep in sync.

## 7. What this does NOT do

- It does **not** change the 135-skill registry or the 15 bundles. Their
  fingerprints and releases are untouched.
- It does **not** change `skills-catalog.json` or the roster files. The fleet
  keeps its own vocabulary.
- It does **not** make the two vocabularies one. They are different on
  purpose; the bridge translates, it does not merge.
