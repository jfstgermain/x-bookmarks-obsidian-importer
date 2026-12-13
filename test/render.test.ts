import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { dateFromPostId, normaliseHandle, normaliseTag, titleFromText } from '../src/util.ts';
import type { RawPost } from '../src/db.ts';
import { buildNote } from '../src/render.ts';

function makePost(overrides: Partial<RawPost> = {}): RawPost {
  return {
    id: '1234567890',
    url: 'https://x.com/janedoe/status/1234567890',
    handle: '@janedoe',
    author_name: 'Jane Doe',
    full_text: 'How to build reliable agents',
    text: 'How to build reliable agents',
    created_at: '2026-03-14T10:22:31.000Z',
    lang: 'en',
    conversation_id: '1234567890',
    ref_type: null,
    quoted_id: null,
    quoted_handle: null,
    quoted_text: null,
    article_url: null,
    article_title: null,
    first_seen_at: '2026-10-18T12:00:00.000Z',
    note_path: null,
    body_hash: null,
    user_edited: 0,
    ...overrides,
  } as RawPost;
}

test('filename is date - title, without the handle', () => {
  const note = buildNote(makePost(), [], { addedDate: '2026-10-18' });
  assert.equal(note.filename, '2026-03-14 - How to build reliable agents');
  assert.equal(note.filename.includes('@janedoe'), false, 'the handle already lives in frontmatter');
});

test('filename strips URLs and unsafe characters', () => {
  const note = buildNote(
    makePost({ full_text: 'Look https://t.co/abc and a/b\\c:d "quoted" thing' }),
    [],
    { addedDate: '2026-10-18' },
  );
  assert.equal(note.filename.includes('t.co'), false);
  assert.equal(/[/\\:*?"<>|]/.test(note.filename), false);
});

test('frontmatter carries provenance and defaults', () => {
  const note = buildNote(makePost(), [], { addedDate: '2026-10-18' });
  assert.equal(note.frontmatter.id, '1234567890');
  assert.equal(note.frontmatter.published, '2026-03-14');
  assert.equal(note.frontmatter.added, '2026-10-18');
  assert.equal(note.frontmatter.kind, 'post');
  assert.equal(note.frontmatter.status, 'inbox');
  assert.deepEqual(note.frontmatter.tags, []);
  assert.equal('thread' in note.frontmatter, false, 'no thread link when post starts the thread');
});

test('replies get a thread link to the conversation root', () => {
  const note = buildNote(
    makePost({ id: '222', ref_type: 'replied_to', conversation_id: '111' }),
    [],
    { addedDate: '2026-10-18' },
  );
  assert.equal(note.frontmatter.thread, 'https://x.com/janedoe/status/111');
  assert.equal(note.frontmatter.kind, 'reply');
});

test('quoted posts render a callout', () => {
  const note = buildNote(
    makePost({
      ref_type: 'quoted',
      quoted_id: '999',
      quoted_handle: '@other',
      quoted_text: 'Original insight\nsecond line',
      quoted_created_at: '2026-01-02T00:00:00.000Z',
    }),
    [],
    { addedDate: '2026-10-18' },
  );
  assert.equal(note.frontmatter.kind, 'quote');
  assert.equal(note.frontmatter.quoted, 'https://x.com/other/status/999');
  assert.match(note.body, /> \[!quote\] Quoted · @other · 2026-01-02/);
  assert.match(note.body, /> Original insight\n> second line/);
});

test('retweets lead with the original content', () => {
  const note = buildNote(
    makePost({
      ref_type: 'retweeted',
      full_text: 'RT @other: the original point',
      quoted_id: '999',
      quoted_handle: '@other',
      quoted_text: 'the original point',
    }),
    [],
    { addedDate: '2026-10-18' },
  );
  assert.equal(note.frontmatter.kind, 'retweet');
  assert.match(note.body, /> \[!quote\] Retweeted from @other/);
  assert.match(note.body, /the original point/);
  assert.equal(note.body.includes('RT @other: the original point'), false);
});

test('downloaded media embeds as a wikilink, remote media as markdown', () => {
  const local = buildNote(makePost(), [
    { idx: 0, type: 'photo', local_file: '1234567890-1.jpg', url: null, preview_url: null, alt_text: 'a diagram' },
  ], { addedDate: '2026-10-18' });
  assert.match(local.body, /!\[\[1234567890-1\.jpg\|a diagram\]\]/);
  assert.deepEqual(local.frontmatter.media, ['photo']);

  const remote = buildNote(makePost(), [
    { idx: 0, type: 'photo', local_file: null, url: 'https://pbs.twimg.com/media/x.jpg', preview_url: null, alt_text: null },
  ], { addedDate: '2026-10-18' });
  assert.match(remote.body, /!\[\]\(https:\/\/pbs\.twimg\.com\/media\/x\.jpg\)/);
});

test('video without a download links to the X viewer', () => {
  const note = buildNote(makePost(), [
    { idx: 0, type: 'video', local_file: null, url: null, preview_url: 'https://pbs.twimg.com/poster.jpg', alt_text: null },
  ], { addedDate: '2026-10-18' });
  assert.match(note.body, /\[▶ Video\]\(https:\/\/x\.com\/janedoe\/status\/1234567890\/video\/1\)/);
});

test('article posts are labelled as articles', () => {
  const note = buildNote(
    makePost({ article_url: 'https://x.com/janedoe/status/1234567890', article_title: 'Long read' }),
    [],
    { addedDate: '2026-10-18' },
  );
  assert.equal(note.frontmatter.kind, 'article');
  assert.match(note.body, /\*\*Linked article:\*\* Long read/);
});

test('a full article body is preserved under its own heading', () => {
  const note = buildNote(
    makePost({
      full_text: 'https://t.co/abc',
      article_url: 'https://x.com/i/article/777',
      article_title: 'Harness Engineering',
      article_preview: 'A short preview of the article.',
      article_text: 'The full article body that would otherwise be lost.',
    }),
    [],
    { addedDate: '2026-10-18' },
  );
  assert.match(note.body, /## Full article/);
  assert.match(note.body, /\*\*Harness Engineering\*\*/);
  assert.match(note.body, /The full article body that would otherwise be lost\./);
  assert.match(note.body, /A short preview of the article\./, 'preview leads the note');
  assert.equal(note.body.includes('https://t.co/abc'), false, 'bare link stub dropped when the article exists');
  assert.match(note.body, /## Full article[\s\S]*## My notes/, 'user section stays last');
});

test('shared links render with their titles instead of dead t.co urls', () => {
  const note = buildNote(
    makePost({
      full_text: 'great read https://t.co/zzz',
      links_json: JSON.stringify([
        { expanded: 'https://example.com/post', display: 'example.com/post', title: 'A useful post', description: null, url: null },
        { expanded: 'https://x.com/i/article/777', display: 'x.com/i/article', title: 'Harness', description: null, url: null },
      ]),
    }),
    [],
    { addedDate: '2026-10-18' },
  );
  assert.match(note.body, /\*\*Links\*\*\n- \[A useful post\]\(https:\/\/example\.com\/post\)/);
  assert.equal(note.body.includes('x.com/i/article/777'), false, 'article links are not repeated in the link list');
});

test('links without a title fall back to the hostname', () => {
  const note = buildNote(
    makePost({
      links_json: JSON.stringify([
        { expanded: 'https://www.example.org/page', display: null, title: null, description: null, url: null },
      ]),
    }),
    [],
    { addedDate: '2026-10-18' },
  );
  assert.match(note.body, /- \[example\.org\]\(https:\/\/www\.example\.org\/page\)/);
});

test('notes always end with a user-owned section', () => {
  const note = buildNote(makePost(), [], { addedDate: '2026-10-18' });
  assert.match(note.body, /## My notes\n\n$/);
});

test('handle normalisation', () => {
  assert.equal(normaliseHandle('janedoe'), '@janedoe');
  assert.equal(normaliseHandle('@@janedoe'), '@janedoe');
  assert.equal(normaliseHandle(undefined), 'unknown');
});

test('titles drop t.co links and leading mentions', () => {
  assert.equal(titleFromText('@someone: Real content here'), 'Real content here');
  assert.equal(titleFromText('Check this https://t.co/x'), 'Check this');
});

test('post id timestamps decode as a fallback', () => {
  const date = dateFromPostId('1234567890123456789');
  assert.ok(date instanceof Date);
  assert.ok(date!.getUTCFullYear() >= 2010 && date!.getUTCFullYear() <= 2030);
});

test('hashtags in the source text are escaped so Obsidian does not read them as tags', () => {
  const note = buildNote(
    makePost({
      full_text: 'Shipped PR #174 and Issue #1397 for #AI users. #174，直接塞进了默认开启的',
    }),
    [],
    { addedDate: '2026-10-18' },
  );
  assert.match(note.body, /PR \\#174 and Issue \\#1397 for \\#AI users/);
  assert.match(note.body, /\\#174，直接塞进了/);
  assert.equal(/(?<![\\\w])#\d/.test(note.body), false, 'no bare numeric tag survives');
});

test('escaping leaves headings, code and urls alone', () => {
  const note = buildNote(
    makePost({
      full_text: '## Real heading\n\n```\nnpm run #build\n```\n\nUse `#tag` literally.\n\nSee https://x.com/a/status/1#reply',
    }),
    [],
    { addedDate: '2026-10-18' },
  );
  assert.match(note.body, /^## Real heading/m, 'headings stay headings');
  assert.match(note.body, /\nnpm run #build\n/, 'fenced code is untouched');
  assert.match(note.body, /`#tag`/, 'inline code is untouched');
  assert.match(note.body, /status\/1#reply/, 'url fragments are not escaped');
});

test('a translated note escapes hashtags too', () => {
  const note = buildNote(
    makePost({
      lang: 'zh',
      full_text: '原文 #174',
      translation_lang: 'en',
      translation_text: 'Translated #174 text',
    }),
    [],
    { addedDate: '2026-10-18' },
  );
  assert.match(note.body, /^Translated \\#174 text/);
  assert.match(note.body, /## Original text \(Chinese\)\n\n原文 \\#174/);
  assert.deepEqual(note.frontmatter.tags, []);
  assert.equal(note.frontmatter.translation, 'en');
});

test('tag normalisation keeps English slugs and rejects the rest', () => {
  assert.equal(normaliseTag('#AI'), 'ai');
  assert.equal(normaliseTag('  Dev Tools '), 'dev-tools');
  assert.equal(normaliseTag('obsidian_pkm'), 'obsidian-pkm');
  assert.equal(normaliseTag('#174'), null);
  assert.equal(normaliseTag('用户'), null);
  assert.equal(normaliseTag('#'), null);
  assert.equal(normaliseTag(''), null);
});
