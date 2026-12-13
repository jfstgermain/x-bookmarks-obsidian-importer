import { existsSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { dirtyPosts, kindOf, mediaForPost, markRendered, qualifyingHandles, type RawPost } from './db.ts';
import {
  composeNote,
  mergeFrontmatter,
  splitFrontmatter,
  type Frontmatter,
} from './frontmatter.ts';
import { log } from './log.ts';
import {
  escapeHashTags,
  normaliseHandle,
  postUrl,
  sanitizeFilename,
  sha256hex,
  titleFromText,
} from './util.ts';
import { writeFileAtomic } from './vault-io.ts';

const sanitiseTitle = (name: string): string => sanitizeFilename(name, 140);

export const MANAGED_KEYS = [
  'id',
  'url',
  'handle',
  'author',
  'published',
  'added',
  'lang',
  'kind',
  'thread',
  'quoted',
  'article',
  'media',
  'translation',
];

/** Seeded once on creation, then owned by the user. */
export const CREATE_ONLY_KEYS = ['status', 'tags', 'summary'];

export type MediaFile = {
  idx: number;
  type: string | null;
  local_file: string | null;
  url: string | null;
  preview_url: string | null;
  alt_text: string | null;
};

type NoteLink = {
  expanded: string;
  display: string | null;
  title: string | null;
  description: string | null;
};

function parseLinks(raw: unknown): NoteLink[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw)) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (link): link is NoteLink =>
        Boolean(link) && typeof link === 'object' && typeof (link as NoteLink).expanded === 'string',
    );
  } catch {
    return [];
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  fr: 'French',
  es: 'Spanish',
  de: 'German',
  pt: 'Portuguese',
  it: 'Italian',
  nl: 'Dutch',
  zh: 'Chinese',
  ja: 'Japanese',
  ko: 'Korean',
  ru: 'Russian',
  ar: 'Arabic',
  fa: 'Persian',
  hi: 'Hindi',
  pl: 'Polish',
  tr: 'Turkish',
  uk: 'Ukrainian',
  he: 'Hebrew',
};

/** `en` -> `English` for the translation heading; unknown codes are shown as-is. */
function languageName(code: string | null): string {
  if (!code) return 'English';
  return LANGUAGE_NAMES[code] ?? code;
}

const BARE_URL = /^https?:\/\/\S+$/;

export type BuiltNote = {
  filename: string;
  /**
   * Names earlier versions of this note could carry: the legacy `date - @handle - title` form and the
   * name derived from the source text. A rename only ever fires on one of these, so a name the user
   * chose (or a title that drifted upstream) is left alone.
   */
  previousFilenames: string[];
  frontmatter: Frontmatter;
  body: string;
};

function day(value: unknown): string {
  const text = String(value ?? '');
  const d = new Date(text);
  if (Number.isNaN(d.getTime())) return text.slice(0, 10);
  return d.toISOString().slice(0, 10);
}

/** A folded original only earns its callout once it is longer than a glance. */
const FOLD_ORIGINAL_ABOVE = 600;

/**
 * Source text sometimes ends with a stray ``` (authors do this), which would open a code block that
 * swallows the rest of the note — including `## My notes`. Close anything left open.
 */
function balanceFences(text: string): string {
  const fences = text.split('\n').filter((line) => /^\s*(?:```|~~~)/.test(line)).length;
  return fences % 2 === 0 ? text : `${text}\n\`\`\``;
}

function callout(
  title: string,
  text: string,
  footer?: string,
  options: { fold?: boolean } = {},
): string {
  const lines = balanceFences(text)
    .split('\n')
    .map((line) => (line.trim() === '' ? '>' : `> ${line}`))
    .join('\n');
  const tail = footer ? `\n>\n> ${footer}` : '';
  // `[!quote]-` is Obsidian's collapsed-by-default callout.
  const marker = options.fold ? '[!quote]-' : '[!quote]';
  return `> ${marker} ${title}\n${lines}${tail}`;
}

function mediaBlock(post: RawPost, media: MediaFile[]): string {
  if (media.length === 0) return '';
  const parts: string[] = [];
  const postId = String(post.id);

  for (const item of media) {
    const alt = item.alt_text ? escapeHashTags(item.alt_text).replace(/[[\]|]/g, ' ') : '';
    const isVideo = item.type === 'video' || item.type === 'animated_gif';

    if (item.local_file) {
      parts.push(alt ? `![[${item.local_file}|${alt}]]` : `![[${item.local_file}]]`);
      continue;
    }
    if (isVideo) {
      const viewer = `${String(post.url)}/video/${item.idx + 1}`;
      const poster = item.preview_url ? `\n\n[![](${item.preview_url})](${viewer})` : '';
      parts.push(`[▶ Video](${viewer})${poster}`);
      continue;
    }
    const src = item.url ?? item.preview_url;
    if (src) parts.push(alt ? `![${alt}](${src})` : `![](${src})`);
  }

  return parts.join('\n\n');
}

export function buildNote(
  post: RawPost,
  media: MediaFile[],
  options: { addedDate: string; mocHandles?: Set<string> },
): BuiltNote {
  const id = String(post.id);
  const handle = normaliseHandle((post.handle as string | undefined) ?? undefined);
  const author = (post.author_name as string | undefined) ?? handle;
  const publishedRaw = post.created_at ? String(post.created_at) : '';
  const published = day(publishedRaw);
  const url = String(post.url);
  const fullText = String(post.full_text ?? post.text ?? '');
  const refType = (post.ref_type as string | null) ?? null;
  const quotedId = post.quoted_id ? String(post.quoted_id) : null;
  const quotedHandle = post.quoted_handle ? normaliseHandle(String(post.quoted_handle)) : null;
  const quotedUrl = quotedId ? postUrl(quotedHandle ?? 'i', quotedId) : null;
  const conversationId = post.conversation_id ? String(post.conversation_id) : null;
  const threadUrl =
    conversationId && conversationId !== id ? postUrl(handle, conversationId) : null;
  const articleUrl = post.article_url ? String(post.article_url) : null;
  const articleTitle = post.article_title ? String(post.article_title) : null;
  const articleText = post.article_text ? String(post.article_text) : null;
  const articlePreview = post.article_preview ? String(post.article_preview) : null;
  const links = parseLinks(post.links_json);
  const translated = post.translation_text ? String(post.translation_text).trim() : null;
  // `#174`, `#AI`, `#174，直接…`: without escaping, Obsidian harvests every one of these as a tag.
  const translationText = translated ? escapeHashTags(translated) : null;
  const translationLang = translationText
    ? String(post.translation_lang ?? 'en').trim().toLowerCase()
    : null;

  const kind = kindOf(post);

  const frontmatter: Frontmatter = {
    id,
    url,
    handle,
    author,
    published,
    added: options.addedDate,
    kind,
  };
  // Only emit optional keys when they carry a value, so notes stay clean and
  // `'thread' in frontmatter` reliably means "this post is part of a thread".
  // `zxx` (no linguistic content) and `und` (undetermined) show up for link-only and
  // media-only posts; they are noise in a property list.
  const lang = post.lang ? String(post.lang) : '';
  if (lang && lang !== 'zxx' && lang !== 'und') frontmatter.lang = lang;
  if (threadUrl) frontmatter.thread = threadUrl;
  if (quotedUrl) frontmatter.quoted = quotedUrl;
  if (articleUrl) frontmatter.article = articleUrl;
  if (media.length > 0) frontmatter.media = media.map((m) => m.type ?? 'media');
  if (translationLang) frontmatter.translation = translationLang;
  frontmatter.status = 'inbox';
  frontmatter.tags = [];

  const sections: string[] = [];
  // The post's own words. When a translation exists this block moves to the end of the note and the
  // English rendering becomes the body, so `content` is kept separate from `sections`.
  const content: string[] = [];

  if (kind === 'retweet' && post.quoted_text) {
    // A retweet's own text is usually just "RT @someone: …"; the original is the content.
    content.push(
      callout(
        `Retweeted from ${quotedHandle ?? 'unknown'}${post.quoted_created_at ? ` · ${day(post.quoted_created_at)}` : ''}`,
        String(post.quoted_text),
        quotedUrl ? `[Open original](${quotedUrl})` : undefined,
      ),
    );
    if (fullText && !fullText.startsWith('RT @')) content.push(escapeHashTags(fullText));
  } else {
    // A post whose entire text is a bare t.co link carries no information: when we have the
    // article it points at, drop the stub and lead with the preview instead.
    const textIsBareLink = BARE_URL.test(fullText.trim());
    if (!(textIsBareLink && (articlePreview || articleText))) content.push(escapeHashTags(fullText));
    if (articlePreview) content.push(escapeHashTags(articlePreview));
    if (kind === 'quote' && post.quoted_text) {
      content.push(
        callout(
          `Quoted · ${quotedHandle ?? 'unknown'}${post.quoted_created_at ? ` · ${day(post.quoted_created_at)}` : ''}`,
          escapeHashTags(String(post.quoted_text)),
          quotedUrl ? `[Open quoted post](${quotedUrl})` : undefined,
        ),
      );
    }
  }

  // Translated notes lead with English; the source text is preserved verbatim at the end.
  if (translationText) sections.push(balanceFences(translationText));
  else sections.push(...content);

  const mediaText = mediaBlock(post, media);
  if (mediaText) sections.push(mediaText);

  if (articleUrl) {
    sections.push(
      `**Linked article:** ${articleTitle ? `${escapeHashTags(articleTitle)} — ` : ''}[read it on X](${articleUrl})`,
    );
  }

  const externalLinks = links.filter((link) => !/\/i\/article\//.test(link.expanded));
  if (externalLinks.length > 0) {
    const items = externalLinks.map((link) => {
      const label = link.title?.trim() || hostOf(link.expanded);
      return `- [${label.replace(/[[\]]/g, '')}](${link.expanded})`;
    });
    sections.push(`**Links**\n${items.join('\n')}`);
  }

  const footerBits = [`[View on X](${url})`];
  if (threadUrl) footerBits.push(`[Thread](${threadUrl})`);
  const authorHandle = normaliseHandle(String(post.handle ?? ''));
  // Link to the author's index only when one exists, otherwise Obsidian shows a ghost node.
  if (!options.mocHandles || options.mocHandles.has(authorHandle)) {
    footerBits.push(`[[${authorHandle}]]`);
  } else {
    footerBits.push(authorHandle);
  }
  footerBits.push(`imported ${options.addedDate}`);
  sections.push(`---\n${footerBits.join(' · ')}`);

  const articleBlock = articleText
    ? balanceFences(
        `${articleTitle ? `**${escapeHashTags(articleTitle)}**\n\n` : ''}${escapeHashTags(articleText.trim())}`,
      )
    : '';

  // Untranslated notes keep the article under its own heading. Translated ones fold the source text
  // and the source article into a single `## Original text` section at the end, because the English
  // article already leads the note.
  const sourceLang = post.lang ? String(post.lang) : '';
  const originalHeading = `Original text${sourceLang ? ` (${languageName(sourceLang)})` : ''}`;
  const originalBody = [...content, articleBlock].filter(Boolean).join('\n\n');
  // A translated article would otherwise bury the note's own words: fold the source instead of
  // printing thousands of characters of it under the English rendering.
  const foldOriginal = Boolean(articleText) || originalBody.length > FOLD_ORIGINAL_ABOVE;

  const tail = translationText
    ? foldOriginal
      ? callout(originalHeading, originalBody, undefined, { fold: true })
      : `## ${originalHeading}\n\n${originalBody}`
    : articleBlock
      ? `## Full article\n\n${articleBlock}`
      : '';

  // One stray fence anywhere in the source would otherwise turn `## My notes` into code.
  const generated = balanceFences(
    `${sections
      .map((section) => section.trim())
      .filter(Boolean)
      .join('\n\n')}${tail ? `\n\n${tail}` : ''}`,
  );
  const body = `${generated}\n\n## My notes\n\n`;

  // The title follows whatever language the note leads with, so a translated note is findable by its
  // English name.
  const titleSource = translationText || fullText || String(post.quoted_text ?? '');
  const sourceTitle = titleFromText(fullText || String(post.quoted_text ?? '')) || `post ${id}`;
  const title = titleFromText(titleSource) || `post ${id}`;
  // The handle already lives in frontmatter, so the filename stays date - title.
  const filename = sanitiseTitle(`${published || 'undated'} - ${title}`);

  const historyParts = [`${published || 'undated'} - ${handle} - ${sourceTitle}`];
  if (sourceTitle !== title) historyParts.push(`${published || 'undated'} - ${sourceTitle}`);

  return {
    filename,
    previousFilenames: historyParts.map(sanitiseTitle),
    frontmatter,
    body,
  };
}

export type VaultIndexEntry = {
  path: string;
  body: string;
  frontmatter: Frontmatter | null;
};

export type VaultIndex = Map<string, VaultIndexEntry>;

/** Index existing notes by their `id` property so moved/renamed notes are still found. */
export function buildVaultIndex(vaultPath: string, folders: string[]): VaultIndex {
  const index: VaultIndex = new Map();
  for (const folder of folders) {
    const root = join(vaultPath, folder);
    let entries;
    try {
      entries = readdirSync(root, { recursive: true, withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const absolute = join(entry.parentPath, entry.name);
      let content: string;
      try {
        content = readFileSync(absolute, 'utf8');
      } catch {
        continue;
      }
      const { frontmatter, body } = splitFrontmatter(content);
      const id = frontmatter?.id;
      if (id === undefined || id === null) continue;
      index.set(String(id), {
        path: relative(vaultPath, absolute),
        body,
        frontmatter,
      });
    }
  }
  return index;
}

export type RenderOutcome = 'created' | 'updated' | 'body-preserved' | 'unchanged';

export type RenderSummary = {
  created: number;
  updated: number;
  renamed: number;
  migratedTags: number;
  bodyPreserved: number;
  unchanged: number;
  errors: number;
};

export function renderAll(
  db: DatabaseSync,
  config: Config,
  options: { limit?: number; force?: boolean; all?: boolean } = {},
): RenderSummary {
  const summary: RenderSummary = {
    created: 0,
    updated: 0,
    renamed: 0,
    migratedTags: 0,
    bodyPreserved: 0,
    unchanged: 0,
    errors: 0,
  };

  const posts = dirtyPosts(db, { limit: options.limit, all: options.all });
  if (posts.length === 0) return summary;

  const index = buildVaultIndex(config.vaultPath, [
    config.inboxDir,
    config.libraryDir,
    config.authorsDir,
  ]);
  const mocHandles = qualifyingHandles(db, config.authorIndexMinPosts);

  const takenPaths = new Set([...index.values()].map((entry) => entry.path));

  /** Free means: not another note in the index, not on disk (ignoring the file being renamed). */
  const isFreePath = (path: string, ignore?: string): boolean =>
    path === ignore || (!takenPaths.has(path) && !existsSync(join(config.vaultPath, path)));

  /** First free `dir/filename.md`, falling back to an id-suffixed name on collision. */
  const uniqueNotePath = (dir: string, filename: string, id: string, ignore?: string): string => {
    const candidate = join(dir, `${filename}.md`);
    if (isFreePath(candidate, ignore)) return candidate;
    const suffixed = join(dir, `${filename} - ${id}.md`);
    if (isFreePath(suffixed, ignore)) return suffixed;
    return join(dir, `${filename} - ${id}-${sha256hex(filename).slice(0, 6)}.md`);
  };

  for (const post of posts) {
    try {
      const id = String(post.id);
      const media = mediaForPost(db, id) as unknown as MediaFile[];
      const addedDate = day(post.first_seen_at ?? new Date().toISOString());
      const note = buildNote(post, media, { addedDate, mocHandles });

      const existing = index.get(id);
      const generatedBody = note.body;
      const storedHash = post.body_hash ? String(post.body_hash) : null;
      const currentBodyHash = existing ? sha256hex(existing.body.trim()) : null;
      const userEditedBody =
        existing !== undefined && storedHash !== null && currentBodyHash !== storedHash;

      if (!existing) {
        const target = uniqueNotePath(config.inboxDir, note.filename, id);
        writeFileAtomic(join(config.vaultPath, target), composeNote(note.frontmatter, generatedBody));
        markRendered(db, id, target, sha256hex(generatedBody.trim()), false);
        index.set(id, { path: target, body: generatedBody, frontmatter: note.frontmatter });
        takenPaths.add(target);
        summary.created += 1;
        continue;
      }

      // Rename when the generated filename moved on — a legacy `@handle` segment, or a new title
      // because a translation arrived. Only while the note still sits where the importer left it (a
      // moved note has a stale db path, so the user owns that name).
      let currentPath = existing.path;
      const stillAtOwnPath = post.note_path === null || String(post.note_path) === currentPath;
      const wantedName = `${note.filename}.md`;
      const currentName = basename(currentPath);
      const renameable = new Set([...note.previousFilenames, note.filename].map((name) => `${name}.md`));
      if (stillAtOwnPath && currentName !== wantedName && renameable.has(currentName)) {
        const renamedPath = uniqueNotePath(dirname(currentPath), note.filename, id, currentPath);
        if (renamedPath !== currentPath) {
          renameSync(join(config.vaultPath, currentPath), join(config.vaultPath, renamedPath));
          takenPaths.delete(currentPath);
          takenPaths.add(renamedPath);
          currentPath = renamedPath;
          existing.path = renamedPath;
          summary.renamed += 1;
        }
      }

      const keptBody = userEditedBody && !options.force ? existing.body : generatedBody;
      const mergedFrontmatter = mergeFrontmatter(existing.frontmatter, note.frontmatter, {
        managedKeys: MANAGED_KEYS,
        createOnlyKeys: CREATE_ONLY_KEYS,
      });
      // `topics` was the old name of `tags`; carry the decision over so the tag pane sees it.
      const legacyTopics = mergedFrontmatter.topics;
      if (legacyTopics !== undefined) {
        const currentTags = mergedFrontmatter.tags;
        const untagged = !Array.isArray(currentTags) || currentTags.length === 0;
        if (untagged && Array.isArray(legacyTopics) && legacyTopics.length > 0) {
          mergedFrontmatter.tags = legacyTopics;
          summary.migratedTags += 1;
        }
        delete mergedFrontmatter.topics;
      }
      const nextContent = composeNote(mergedFrontmatter, keptBody);
      const absolute = join(config.vaultPath, currentPath);
      const previous = readFileSync(absolute, 'utf8');

      if (previous === nextContent) {
        markRendered(db, id, currentPath, sha256hex(keptBody.trim()), userEditedBody);
        index.set(id, { path: currentPath, body: keptBody, frontmatter: mergedFrontmatter });
        if (userEditedBody) summary.bodyPreserved += 1;
        else summary.unchanged += 1;
        continue;
      }

      writeFileAtomic(absolute, nextContent);
      markRendered(db, id, currentPath, sha256hex(keptBody.trim()), userEditedBody);
      index.set(id, { path: currentPath, body: keptBody, frontmatter: mergedFrontmatter });
      if (userEditedBody && !options.force) summary.bodyPreserved += 1;
      else summary.updated += 1;
    } catch (error) {
      summary.errors += 1;
      log.error(`Failed to render post ${String(post.id)}: ${(error as Error).message}`);
    }
  }

  return summary;
}

export { titleFromText };
