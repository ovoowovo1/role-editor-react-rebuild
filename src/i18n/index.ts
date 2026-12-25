import { useSyncExternalStore } from 'react';
import { zhTW } from './zh-TW';
import { en } from './en';

export type Locale = 'zh-TW' | 'en';
export type TranslationParams = Record<string, string | number>;

const LOCALE_STORAGE_KEY = 'tw-role-editor-locale';
const translations: Record<Locale, Record<string, string>> = { 'zh-TW': zhTW, en };
const listeners = new Set<() => void>();

function readInitialLocale(): Locale {
  if (typeof window === 'undefined') return 'zh-TW';
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === 'en' || saved === 'zh-TW') return saved;
  } catch {
    // Ignore storage access errors (private mode / sandboxed iframe).
  }
  return 'zh-TW';
}

let _locale: Locale = readInitialLocale();

function syncDocumentLang(locale: Locale): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = locale;
  }
}

syncDocumentLang(_locale);

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setLocale(locale: Locale): void {
  if (_locale === locale) return;
  _locale = locale;
  syncDocumentLang(locale);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    } catch {
      // Ignore storage access errors.
    }
  }
  for (const listener of listeners) listener();
}

export function toggleLocale(): Locale {
  const next: Locale = _locale === 'zh-TW' ? 'en' : 'zh-TW';
  setLocale(next);
  return next;
}

export function getLocale(): Locale {
  return _locale;
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale, () => 'zh-TW');
}

export function t(key: string, params?: TranslationParams): string {
  const template = translations[_locale]?.[key] ?? translations.en?.[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? `{${k}}`));
}
