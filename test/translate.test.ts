import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULTS, type Config } from '../src/config.ts';
import { openDb, startRun, translationTargets, upsertPost, type PostRow } from '../src/db.ts';
import { splitFrontmatter } from '../src/frontmatter.ts';
import { renderAll } from '../src/render.ts';
import { applyTranslations, pendingTranslations, readTranslationPlan } from '../src/translate.ts';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'xbm-translate-'));
  const vaultPath = join(root, 'vault');
  mkdirSync(join(vaultPath, '.obsidian'), { recursive: true });
  const db = openDb(join(root, 'db.sqlite'));
  const config: Config = { ...DEFAULTS, vaultPath };
  return { root, vaultPath, db, config, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function post(overrides: Partial<PostRow> = {}): PostRow {
  return {
    id: '111',
    url: 'https://x.com/janedoe/status/111',
    authorId: '42',
    authorName: 'Jane Doe',
    handle: '@janedoe',
    text: 'Hola mundo',
    noteText: null,
    fullText: 'Hola mundo',
    createdAt: '2026-03-14T10:00:00.000Z',
    lang: 'es',
    conversationId: '111',
    inReplyToUserId: null,
    refType: null,
    quotedId: null,
    quotedHandle: null,
    quotedName: null,
    quotedText: null,
    quotedCreatedAt: null,
    likeCount: 0,
    retweetCount: 0,
    replyCount: 0,
    quoteCount: 0,
    articleUrl: null,
    articleTitle: null,
    articlePreview: null,
    articleText: null,
    links: [],
    media: [],
    ...overrides,
  };
}

test('only notes outside the native languages are translation targets', () => {
  const { db, config, cleanup } = setup();
  try {
    const run = startRun(db);
    upsertPost(db, post({ id: '111', lang: 'es' }), {}, run);
    upsertPost(db, post({ id: '222', lang: 'en', fullText: 'Hello world' }), {}, run);
    upsertPost(db, post({ id: '333', lang: 'fr', fullText: 'Bonjour' }), {}, run);
    upsertPost(db, post({ id: '444', lang: 'zxx' }), {}, run);

    const targets = translationTargets(db, config.nativeLangs);
    assert.deepEqual(
      targets.map((target) => target.id),
      ['111'],
      'English, French and no-linguistic-content posts are left alone',
    );
    assert.equal(targets[0]!.source, 'Hola mundo');
    assert.equal(targets[0]!.lang, 'es');
  } finally {
    cleanup();
  }
});

test('a translated post leads with English and keeps the original at the end', () => {
  const { db, vaultPath, config, cleanup } = setup();
  try {
    const run = startRun(db);
    upsertPost(db, post(), {}, run);
    renderAll(db, config);

    assert.equal(pendingTranslations(config, db).length, 1, 'a Spanish post is pending');

    const summary = applyTranslations(db, [{ id: '111', lang: 'en', text: 'Hello world' }], 'en');
    assert.equal(summary.updated, 1);
    assert.equal(pendingTranslations(config, db).length, 0, 'translated posts leave the queue');

    const rendered = renderAll(db, config);
    assert.equal(rendered.updated, 1);
    assert.equal(rendered.renamed, 1, 'the filename follows the English title');

    const note = readFileSync(join(vaultPath, 'Inbox', '2026-03-14 - Hello world.md'), 'utf8');
    const { frontmatter, body } = splitFrontmatter(note);
    assert.equal(frontmatter?.translation, 'en');
    assert.match(body, /^Hello world/, 'the translation is the primary text');
    assert.match(body, /## Original text \(Spanish\)\n\nHola mundo/);
    assert.match(body, /## Original text \(Spanish\)[\s\S]*## My notes/, 'the original stays above the user section');
    assert.equal(body.includes('## Translation'), false, 'no translation heading on a primary-language note');
  } finally {
    cleanup();
  }
});

test('re-rendering with --all keeps the translation', () => {
  const { db, vaultPath, config, cleanup } = setup();
  try {
    const run = startRun(db);
    upsertPost(db, post(), {}, run);
    renderAll(db, config);
    applyTranslations(db, [{ id: '111', lang: 'en', text: 'Hello world' }], 'en');
    renderAll(db, config);

    renderAll(db, config, { all: true, force: true });
    const note = readFileSync(join(vaultPath, 'Inbox', '2026-03-14 - Hello world.md'), 'utf8');
    assert.match(note, /^Hello world/m);
    assert.match(note, /## Original text \(Spanish\)\n\nHola mundo/);
  } finally {
    cleanup();
  }
});

test('a translated article folds the source into a collapsed callout', () => {
  const { db, vaultPath, config, cleanup } = setup();
  try {
    const run = startRun(db);
    upsertPost(
      db,
      post({
        articleUrl: 'https://x.com/i/article/777',
        articleTitle: 'Supervivencia',
        articleText: 'Cuerpo del artículo original.',
      }),
      {},
      run,
    );
    renderAll(db, config);
    applyTranslations(db, [{ id: '111', lang: 'en', text: 'Hello world' }], 'en');
    renderAll(db, config);

    const note = readFileSync(join(vaultPath, 'Inbox', '2026-03-14 - Hello world.md'), 'utf8');
    assert.match(note, /^> \[!quote\]- Original text \(Spanish\)$/m, 'collapsed by default');
    assert.match(note, /> \*\*Supervivencia\*\*/);
    assert.match(note, /> Cuerpo del artículo original\./);
    assert.match(note, /> Hola mundo/, 'the source post text is in the callout too');
    assert.equal(note.includes('## Full article'), false, 'the source article is folded into the original block');
    assert.equal(note.includes('## Original text'), false, 'no second heading next to the callout');
    assert.match(note, /\[!quote\]- Original text \(Spanish\)[\s\S]*## My notes/, 'callout stays above the user section');
  } finally {
    cleanup();
  }
});

test('a short source stays unfolded, a long one folds', () => {
  const { db, vaultPath, config, cleanup } = setup();
  try {
    const run = startRun(db);
    upsertPost(db, post({ id: '111', fullText: 'Hola mundo' }), {}, run);
    upsertPost(
      db,
      post({ id: '222', url: 'https://x.com/j/status/222', fullText: 'x'.repeat(700) }),
      {},
      run,
    );
    renderAll(db, config);
    applyTranslations(
      db,
      [
        { id: '111', lang: 'en', text: 'Hello world' },
        { id: '222', lang: 'en', text: 'A very long English rendering' },
      ],
      'en',
    );
    renderAll(db, config);

    const short = readFileSync(join(vaultPath, 'Inbox', '2026-03-14 - Hello world.md'), 'utf8');
    assert.match(short, /## Original text \(Spanish\)\n\nHola mundo/, 'a one-line source stays visible');

    const long = readFileSync(join(vaultPath, 'Inbox', '2026-03-14 - A very long English rendering.md'), 'utf8');
    assert.match(long, /> \[!quote\]- Original text \(Spanish\)/);
  } finally {
    cleanup();
  }
});

test('a translation into the wrong language is reported, not stored', () => {
  const { db, config, cleanup } = setup();
  try {
    const run = startRun(db);
    upsertPost(db, post(), {}, run);

    const summary = applyTranslations(
      db,
      [
        { id: '111', lang: 'fr', text: 'Bonjour le monde' },
        { id: '999', lang: 'en', text: 'Unknown post' },
        { id: '111', lang: 'en', text: '' },
      ],
      'en',
    );
    assert.equal(summary.updated, 0);
    assert.deepEqual(summary.wrongLang, ['111:fr']);
    assert.deepEqual(summary.unknownIds, ['999']);
    assert.equal(summary.empty, 1);
  } finally {
    cleanup();
  }
});

test('plan files are read from both array and {entries} shapes', () => {
  const { root, cleanup } = setup();
  try {
    const arrayFile = join(root, 'array.json');
    writeFileSync(arrayFile, JSON.stringify([{ id: '1', lang: 'en', text: 'One' }]));
    assert.deepEqual(readTranslationPlan(arrayFile), [{ id: '1', lang: 'en', text: 'One' }]);

    const objectFile = join(root, 'object.json');
    writeFileSync(objectFile, JSON.stringify({ entries: [{ id: '2', text: 'Two' }] }));
    assert.deepEqual(readTranslationPlan(objectFile), [{ id: '2', lang: '', text: 'Two' }]);
  } finally {
    cleanup();
  }
});

test('an unbalanced code fence in the source cannot swallow the rest of the note', () => {
  const { db, vaultPath, config, cleanup } = setup();
  try {
    const run = startRun(db);
    const fence = '```';
    // A long source (so the original gets folded) that leaves a fence open at the end.
    const source = [`${'palabra '.repeat(120)}`, fence, 'codigo'].join('\n');
    upsertPost(db, post({ fullText: source }), {}, run);
    renderAll(db, config);
    applyTranslations(
      db,
      [{ id: '111', lang: 'en', text: ['Hello', fence, 'code', fence].join('\n') }],
      'en',
    );
    renderAll(db, config);

    const note = readdirSync(join(vaultPath, 'Inbox'))
      .map((name) => readFileSync(join(vaultPath, 'Inbox', name), 'utf8'))
      .join('');
    const callout = note.slice(note.indexOf('> [!quote]- Original text'));
    assert.match(callout, /^> ```$/m, 'the stray fence is closed inside the callout');
    assert.match(note, /^## My notes$/m, 'the user section is still a heading, not code');
  } finally {
    cleanup();
  }
});
