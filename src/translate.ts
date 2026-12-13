import { existsSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { setTranslation, translationTargets, type TranslationTarget } from './db.ts';

/** One entry of a translation plan: the model's output for a single note. */
export type TranslationEntry = {
  id: string;
  lang: string;
  text: string;
};

export type TranslationApplySummary = {
  updated: number;
  skipped: number;
  empty: number;
  unknownIds: string[];
  wrongLang: string[];
};

/** Notes whose language is outside `nativeLangs` and that carry no translation yet. */
export function pendingTranslations(
  config: Config,
  db: DatabaseSync,
  limit?: number,
): TranslationTarget[] {
  return translationTargets(db, config.nativeLangs, limit).filter((target) => target.source !== '');
}

/** Parse a plan file: `[{id, lang, text}]` or `{ entries: [...] }`. */
export function readTranslationPlan(file: string): TranslationEntry[] {
  if (!existsSync(file)) throw new Error(`Translation plan not found: ${file}`);
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : ((parsed as { entries?: unknown }).entries as unknown[]) ?? [];
  if (!Array.isArray(list)) throw new Error(`Translation plan has no entries: ${file}`);

  const entries: TranslationEntry[] = [];
  for (const raw of list) {
    const item = raw as Record<string, unknown>;
    const id = String(item.id ?? '').trim();
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!id) continue;
    entries.push({
      id,
      lang: String(item.lang ?? '').trim().toLowerCase(),
      text,
    });
  }
  return entries;
}

/**
 * Store translations in the database. The vault is only touched by the next `render`, so this is
 * safe to apply in bulk and re-run: an id that is already translated is simply overwritten.
 */
export function applyTranslations(
  db: DatabaseSync,
  entries: TranslationEntry[],
  targetLang: string,
): TranslationApplySummary {
  const summary: TranslationApplySummary = {
    updated: 0,
    skipped: 0,
    empty: 0,
    unknownIds: [],
    wrongLang: [],
  };

  const exists = db.prepare('SELECT id FROM posts WHERE id = ?');

  for (const entry of entries) {
    if (!exists.get(entry.id)) {
      summary.unknownIds.push(entry.id);
      continue;
    }
    if (entry.lang && entry.lang !== targetLang) {
      // A translation into the wrong language is a mistake worth surfacing, not silently storing.
      summary.wrongLang.push(`${entry.id}:${entry.lang}`);
      continue;
    }
    if (!entry.text) {
      summary.empty += 1;
      continue;
    }
    setTranslation(db, entry.id, targetLang, entry.text);
    summary.updated += 1;
  }

  return summary;
}

export function describeTranslationApply(
  summary: TranslationApplySummary,
  dryRun = false,
): string {
  const bits = [
    `${summary.updated} translated`,
    summary.empty ? `${summary.empty} empty` : '',
    summary.unknownIds.length ? `${summary.unknownIds.length} unknown ids` : '',
    summary.wrongLang.length ? `${summary.wrongLang.length} wrong language` : '',
    dryRun ? 'DRY RUN' : '',
  ].filter(Boolean);
  return bits.join(' · ');
}
