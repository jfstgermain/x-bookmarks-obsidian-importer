---
name: x-bookmarks-triage
description: Triage imported X (Twitter) bookmarks in the Obsidian vault — read the digest, assign English tags from a controlled vocabulary, translate non-English/French notes into English, set keep/drop status, and file notes into Library/<year>/. Use when asked to triage, tag, translate, organize, sort, or review bookmarks imported by x-bookmarks-obsidian-importer, or when a bookmark batch is sitting untriaged in Inbox/.
---

# X bookmarks triage

You are triaging a personal X-bookmarks archive. The importer already fetched, rendered and
deduplicated everything; your job is the only part a script cannot do — **deciding what each saved
post is about**, and recording that decision so it is queryable forever.

## Where things are

- **Tool repo:** `~/dev/x-bookmarks-obsidian-importer` — run every command from there.
- **Vault:** resolve with `jq -r .vaultPath ~/.config/x-bookmarks-importer/config.json`. Do not hardcode it.
- **Vocabulary:** `TAGS.md` in the repo root. Read it before tagging anything. It is the contract.
- **Plan archive:** write plans to `data/triage-plans/YYYY-MM-DD-<reason>.json` and translations to
  `data/translation-plans/YYYY-MM-DD-<lang>.json`. These are the record of *why* a note carries its
  tags and its English text, and are worth more than the tags once the vault is large.

Note names are `YYYY-MM-DD - <title>`; the author handle lives only in the `handle` property, never in
the filename. Never rename a note by hand — the importer owns names and follows notes by `id`.

## Hard rules

1. **Tag only from `TAGS.md`, in English.** If nothing fits, keep the note and use `unsorted`; then tell the
   user which notes landed there and why. To add a vocabulary entry, propose it with examples and
   wait — never invent a tag mid-run.
2. **Never touch the note body.** No editing `## My notes`, no rewriting the generated sections, no
   "cleanup". `triage` only writes `tags`, `status` and (optionally) `summary`. The one body change
   the archive allows is a translation, and even that goes through `translate --plan` into SQLite —
   never by editing the file.
3. **Never fabricate a `summary`.** Leave it absent unless the user asked for summaries, or unless a
   note is genuinely long-form and you were asked to make it skimmable.
4. **Never drop a bookmark unless explicitly told to.** Default is `status: kept`. If the user says
   "triage with judgment", propose a drop list and wait for approval before applying it.
5. **Always dry-run before applying.** Report the count and the topic distribution. Do not ask for
   confirmation on individual tags — that is the tedious work you are replacing.
6. **Never run `sync` as part of triage.** It spends real API credits. Triage is local and free.
   `reingest` is also free and may be run freely.
7. **Translate into English by default, and never lose the original.** Any note whose `lang` is not
   in `nativeLangs` (default `en`, `fr`) is rewritten in English: the English is the body, the title
   and the filename, and the source text is kept verbatim in a `## Original text (<language>)`
   section at the end. Translating is part of a normal run unless the user says otherwise.

## Procedure

### 1. See what is waiting

```bash
cd ~/dev/x-bookmarks-obsidian-importer
node src/cli.ts status                 # how many notes, current status breakdown
node src/cli.ts digest --out /tmp/digest.json
```

`digest` emits one JSON object per note: `id`, `path`, `handle`, `author`, `published`, `kind`,
`media`, current `tags`, and a ~320-character `excerpt`. It is deliberately compact — read it
instead of opening 100 notes.

If the digest is large, work in slices. The `excerpt` is cut off before `## Full article`, so for
`kind: article` notes read the note itself before tagging (they can be 20,000+ words).

### 2. Fix content gaps first, if any

If excerpts are empty, are bare `t.co` URLs, or say `Links - twitter.com`, the ingester may have run
before article/link extraction existed. That is recoverable for free from the archived API pages:

```bash
node src/cli.ts reingest     # replays data/raw/*.json, re-renders notes — no API cost
```

Then re-run `digest`. Only after this should `unsorted` even be a candidate.

If note filenames still carry ` - @handle - `, the vault predates the current naming scheme. The
migration is free and local: `node src/cli.ts render --all` renames those notes and leaves any name a
human chose alone. Run `node src/cli.ts views` afterwards so the author indexes point at the new
basenames.

### 3. Decide tags

For each note, in one pass, assign `tags` per `TAGS.md`: 1 tag normally, 2 when the note genuinely
spans two lanes. Judge the *content*, not the author or the framing. Tags are always English
lowercase slugs, even for a note written in Chinese or Spanish.

- Retweets and quotes: tag the content being surfaced, not the wrapper.
- Non-English posts: tag in the same vocabulary; tag the meaning, not the language.
- Roadmaps and curricula: `learning` plus the domain (`career`, `ai-engineering`, …).
- Hype-thread posts about agents building trading systems: `crypto-trading` + `ai-agents`.
- Marketing-voice posts about AI changing jobs: `ai-economy`, even if the tone is personal.

Stay ruthlessly consistent with previously applied tags. If a note's existing `tags` are already
correct, skip it — do not re-tag for style.

Tags are frontmatter (`tags: [ai-agents, dev-tools]`), which is what surfaces them in Obsidian's tag
pane and in Notebook Navigator. Never write `#tag` into the body: hashtags inside post text
(`PR #174`, `#AI`) are escaped by the renderer so they cannot pollute the tag list, and a hashtag you
add yourself would break that.

### 4. Translate everything you do not read

Notes in a language outside `nativeLangs` are rewritten in English. **The English becomes the note**:
the body, the filename and the digest excerpt. The source text moves verbatim into a
`## Original text (<language>)` section at the end, so nothing is lost. The translation is stored in
SQLite, so `render` writes it and `render --force` cannot destroy it.

```bash
node src/cli.ts translate --out /tmp/translate.json   # notes needing a translation + their source
node src/cli.ts translate --plan data/translation-plans/$(date +%F)-en.json
node src/cli.ts render                                 # writes the body and renames the note
node src/cli.ts views                                  # author indexes point at the new names
```

`/tmp/translate.json` gives you, per note: `id`, `handle`, `author`, `lang`, `kind`, `note_path`,
and `source` — the exact text the note body shows, in reading order (post text, quoted text, full
article). Translate `source` and nothing else.

Write the plan as:

```json
{
  "entries": [
    { "id": "2110686719146332542", "lang": "en", "text": "…full English rendering…" }
  ]
}
```

Rules for the translation itself:

- **Faithful, not editorial.** Same claims, same structure, same emphasis. No summarising, no
  "improving", no added commentary, no dropped paragraphs — long numbered threads stay long and
  numbered.
- **The first sentence becomes the filename**, so lead with the post's own opening: no `#` heading, no
  bracketed label like `[Translation]`, no preamble of your own.
- **Preserve markdown structure** (`-` bullets, `1.` lists, `→`, `**bold**`, `>`) and keep every
  `https://t.co/...` URL and `@handle` byte-identical, in place.
- Keep product names, model names, company names and file paths as they are (Docker Desktop, Qwen4, `~/.zshrc`).
- Numbers, prices, dates and quoted speech stay exact. Translate a quotation as a quotation.
- If the source is already English inside a non-English wrapper (a Spanish post quoting an English
  tweet), keep the English part as written.
- **If a note has no translatable content** (a bare link, `herdr + omp + magpie`), still emit the
  entry with the original text: the queue must end empty, and the body then simply mirrors it.
- Do not translate the `## My notes` section, the footer, or the frontmatter.

Verify afterwards: `node src/cli.ts translate --out /tmp/after.json` must report **0** notes, and
`node src/cli.ts digest` should now read in English for every note.

### 5. Write the plan

```json
{
  "entries": [
    { "id": "2103348168377389204", "tags": ["ai-engineering", "learning"] },
    { "id": "2108483841866236269", "tags": ["unsorted"] }
  ]
}
```

`id` must come verbatim from the digest. Plans are idempotent and never touch an unrecognised id.
`triage` normalises every tag (`#AI` → `ai`, spaces → hyphens) and **rejects** anything that cannot be
an English slug — `#174`, `用户`, `# ` — reporting it instead of writing it. If the apply output
mentions rejected tags, fix the plan and re-run.

### 6. Dry-run, then apply

```bash
node src/cli.ts triage --plan data/triage-plans/$(date +%F)-batch.json --status kept --into library --dry-run
node src/cli.ts triage --plan data/triage-plans/$(date +%F)-batch.json --status kept --into library
node src/cli.ts views
```

- `--status kept` stamps the triage decision (use `--status none` to leave status alone).
- `--into library` moves notes to `Library/<published year>/`. Omit it to leave them in `Inbox/`
  when the user is triaging incrementally and wants to revisit.
- `views` rebuilds the Bases and author indexes so the dashboard reflects the new tags immediately.

### 7. Verify and report

```bash
node src/cli.ts digest --folder Library --out /tmp/lib.json
jq -r '[.[].tags[]] | group_by(.) | map({t: .[0], n: length}) | sort_by(-.n) | .[] | "\(.n)\t\(.t)"' /tmp/lib.json
node src/cli.ts translate --out /tmp/after.json && jq 'length' /tmp/after.json   # must be 0
```

Report to the user:

- how many notes were triaged and where they went;
- the topic distribution as a table;
- how many notes were translated, broken down by source language;
- **every `unsorted` note with its id and the reason** (one line each) — this is the honest residue
  and the only thing that needs their eyes;
- anything you noticed that the importer should have caught (missing articles, dropped links, junk
  `lang` values). Do not silently work around an extraction bug — surface it.

## Environment

Node 24+ (the tool uses `node:sqlite` and native type stripping). If a command fails with
`credits depleted`, that is a billing issue on `sync` only — triage never needs credits.

Run `node src/cli.ts help` for the full flag list.
