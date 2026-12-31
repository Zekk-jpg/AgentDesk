import { Fragment, createElement, useSyncExternalStore, type ReactNode } from 'react';
import { tr } from './tr';

/**
 * The interface's languages. Texts are written in English where they are used and looked up in
 * `tr.ts` for Turkish, so a text without a translation doesn't compile.
 */
export type Language = 'en' | 'tr';
export type Text = keyof typeof tr;

export const LANGUAGES: { value: Language; name: string }[] = [
  { value: 'en', name: 'English' },
  { value: 'tr', name: 'Türkçe' }
];

type Names<S extends string> = S extends `${string}{${infer Name}}${infer Rest}` ? Name | Names<Rest> : never;
/** A text without values, for lists of labels. */
export type Label = { [S in Text]: [Names<S>] extends [never] ? S : never }[Text];
type Values<S extends string, V> = [Names<S>] extends [never] ? [] : [values: Record<Names<S>, V>];

const STORAGE_KEY = 'agentdesk.language';

/** The language chosen in Settings; until one is, the computer's if it is Turkish, else English. */
function initialLanguage(): Language {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved === 'en' || saved === 'tr') return saved;
  return navigator.language.toLowerCase().startsWith('tr') ? 'tr' : 'en';
}

let language = initialLanguage();
document.documentElement.lang = language;
const listeners = new Set<() => void>();

export function setLanguage(next: Language): void {
  language = next;
  localStorage.setItem(STORAGE_KEY, next);
  document.documentElement.lang = next;
  for (const listener of listeners) listener();
}

/** The current language. Used in App, so everything is drawn again when it changes. */
export const useLanguage = (): Language =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => language
  );

const translated = (text: Text): string => (language === 'tr' ? tr[text] : text);

/** A text in the current language, with `{name}` replaced by the value of that name. */
export function t<S extends Text>(text: S, ...[values]: Values<S, string | number>): string {
  const all = values as Record<string, string | number> | undefined;
  return translated(text).replace(/\{(\w+)\}/g, (_, name: string) => String(all?.[name]));
}

/** Like `t`, with elements as values. */
export function rich<S extends Text>(text: S, ...[values]: Values<S, ReactNode>): ReactNode {
  const all = values as Record<string, ReactNode> | undefined;
  const parts = translated(text).split(/\{(\w+)\}/);
  return createElement(Fragment, null, ...parts.map((part, i) => (i % 2 ? all?.[part] : part)));
}

/** A text from the main process, which writes English: translated if it is one of the fixed ones. */
export const known = (text: string): string => (Object.hasOwn(tr, text) ? translated(text as Text) : text);

/** For dates and numbers: the computer's own variant of the language if it has one. */
export const locale = (): string =>
  navigator.languages.find((l) => l.toLowerCase().startsWith(language)) ?? (language === 'tr' ? 'tr-TR' : 'en-US');

export const number = (n: number): string => n.toLocaleString(locale());
