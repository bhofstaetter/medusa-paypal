import { describe, expect, it } from 'vitest';

import resources from '../i18n';

const textsOf = (language: keyof typeof resources) =>
  Object.entries(resources[language]).flatMap(([namespace, texts]) =>
    Object.entries(texts).map(([key, text]): [string, string] => [`${namespace}.${key}`, text]),
  );

const placeholdersOf = (language: keyof typeof resources) =>
  Object.fromEntries(
    textsOf(language).map(([key, text]) => [key, (text.match(/\{\{\w+\}\}/g) ?? []).toSorted()] as const),
  );

describe('Texte der Admin-Erweiterung', () => {
  it.each(['de', 'en'] as const)('lässt in %s keinen Text leer', (language) => {
    expect(textsOf(language).filter(([, text]) => text.trim() === '')).toEqual([]);
  });

  it('hat in beiden Sprachen dieselben Schlüssel mit denselben Platzhaltern', () => {
    expect(placeholdersOf('en')).toEqual(placeholdersOf('de'));
  });
});
