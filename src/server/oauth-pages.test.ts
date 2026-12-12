import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  OAUTH_BACK_PATHS, OAUTH_CONSENT_CSP, OAUTH_PAGE_CSP, OAUTH_PAGE_CSS, OAUTH_PAGE_STYLE_HASH, OAUTH_RESULT_TEXTS,
  ENGINE_LESS_PAGE_CLOSE, engineLessPageText, exchangeRefusedText, connectedText, connectedWithMoreText, oauthLangOf, oauthPageHtml, oauthResultHtml, oauthResultText, clientIdOnFixedNameText, SHOWN_PROFILE_NAME_MAX, type OAuthBack, type OAuthText,
} from './oauth-pages.js';

describe('the OAuth page frame', () => {
  it('admits exactly its own stylesheet: the hash in the policy is the hash of the bytes in the page', () => {
    const page = oauthPageHtml('en', 'T', '<p>x</p>');
    const style = /<style>([\s\S]*?)<\/style>/.exec(page)?.[1];
    expect(style).toBe(OAUTH_PAGE_CSS);
    const hash = `'sha256-${createHash('sha256').update(style ?? '', 'utf8').digest('base64')}'`;
    expect(OAUTH_PAGE_STYLE_HASH).toBe(hash);
    expect(OAUTH_PAGE_CSP).toBe(`default-src 'none'; style-src ${hash}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
    expect(OAUTH_CONSENT_CSP).toBe(`default-src 'none'; style-src ${hash}; frame-ancestors 'none'; base-uri 'none'`);
  });

  it('opens nothing but that stylesheet: no script, no unsafe-inline, no other source', () => {
    for (const csp of [OAUTH_PAGE_CSP, OAUTH_CONSENT_CSP]) {
      expect(csp).not.toMatch(/unsafe|script-src|img-src|connect-src|font-src|\*/);
      // The three directives default-src does not cover, each closed.
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'none'");
    }
    // A result page has no form, so none may be sent from it.
    expect(OAUTH_PAGE_CSP).toContain("form-action 'none'");
    // The consent page's form posts here, and the answer is a 302 to the provider's origin.
    // Browsers check form-action against every redirect of the submission, so any form-action
    // short of that origin strands the connect on this page (Chrome, 10.11.2026).
    expect(OAUTH_CONSENT_CSP).not.toContain('form-action');
    const page = oauthPageHtml('de', 'T', '');
    expect(page).not.toMatch(/<script|<link|<img|url\(|@import|\son[a-z]+=/i);
  });

  it('has one style element and one main, the mark first in it', () => {
    const page = oauthPageHtml('en', 'T', '<p>x</p>');
    expect(page.match(/<style>/g)).toHaveLength(1);
    expect(page).toContain('<body><main><p class="mark">lynox</p><p>x</p></main></body>');
  });

  it('escapes the language and the title', () => {
    const page = oauthPageHtml('"x', '<t>', '');
    expect(page).toContain('<html lang="&quot;x">');
    expect(page).toContain('<title>&lt;t&gt;</title>');
  });

  it('follows the reader\'s light or dark setting', () => {
    expect(OAUTH_PAGE_CSS).toContain('@media (prefers-color-scheme:dark)');
    expect(OAUTH_PAGE_CSS).toContain('color-scheme:light dark');
  });
});

describe('the page language', () => {
  it.each([
    ['de', 'de'], ['DE', 'de'], ['de-CH', 'de'], ['de_AT', 'de'], [' de ', 'de'],
    ['en', 'en'], ['fr', 'en'], ['deu', 'en'], ['', 'en'], [undefined, 'en'],
  ] as const)('%j → %s', (language, lang) => {
    expect(oauthLangOf(language)).toBe(lang);
  });
});

describe('the result page', () => {
  const T = { en: 'Something <happened>.', de: 'Etwas <geschah>.' };

  const goDe = (path: string): string => `<a class="go" href="${path}">Zu lynox</a>`;
  const goEn = (path: string): string => `<a class="go" href="${path}">Go to lynox</a>`;

  it('is titled "connected" on a 200, with one button back into lynox', () => {
    expect(oauthResultHtml('de', 200, T, 'apis')).toBe(oauthPageHtml('de', 'Verbunden',
      `<h1>Verbunden</h1><p>Etwas &lt;geschah&gt;.</p>${goDe('/app/settings/apis')}`));
    expect(oauthResultHtml('en', 200, T, 'apis')).toBe(oauthPageHtml('en', 'Connected',
      `<h1>Connected</h1><p>Something &lt;happened&gt;.</p>${goEn('/app/settings/apis')}`));
  });

  it('is titled "not completed" on anything else, with the same button', () => {
    for (const status of [400, 403, 409, 500, 502, 503]) {
      expect(oauthResultHtml('de', status, T, 'app')).toBe(oauthPageHtml('de', 'Verbindung nicht abgeschlossen',
        `<h1>Verbindung nicht abgeschlossen</h1><p>Etwas &lt;geschah&gt;.</p>${goDe('/app')}`));
      expect(oauthResultHtml('en', status, T, 'apis')).toBe(oauthPageHtml('en', 'Connection not completed',
        `<h1>Connection not completed</h1><p>Something &lt;happened&gt;.</p>${goEn('/app/settings/apis')}`));
    }
  });

  it('leads the button only to /app or to Settings → APIs', () => {
    expect(Object.values(OAUTH_BACK_PATHS).sort()).toEqual(['/app', '/app/settings/apis']);
    for (const back of Object.keys(OAUTH_BACK_PATHS) as OAuthBack[]) {
      for (const lang of ['de', 'en'] as const) {
        const hrefs = [...oauthResultHtml(lang, 409, T, back).matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
        expect(hrefs).toEqual([OAUTH_BACK_PATHS[back]]);
      }
    }
  });

  it('never tells anyone to close the tab, on any page, in either language', () => {
    const texts = [...Object.values(OAUTH_RESULT_TEXTS), connectedText('Shopify'), connectedWithMoreText(['write_files'])];
    for (const t of texts) {
      for (const back of ['apis', 'app'] as const) {
        for (const status of [200, 400, 409, 500]) {
          for (const lang of ['de', 'en'] as const) {
            expect(oauthResultHtml(lang, status, t, back)).not.toMatch(/close this tab|Tab schliessen/i);
          }
        }
      }
    }
  });

  it('holds every fixed text in both languages, and the English one no longer says "this engine"', () => {
    for (const [key, t] of Object.entries(OAUTH_RESULT_TEXTS)) {
      expect(t.en.trim(), key).not.toBe('');
      expect(t.de.trim(), key).not.toBe('');
      expect(t.en, key).not.toMatch(/\bengine\b/i);
      expect(t.de, key).not.toMatch(/\bengine\b/i);
    }
  });

  it('names the extra access of a wider grant, the first ten and how many more, in both languages', () => {
    const few = connectedWithMoreText(['read_orders', 'write_orders']);
    expect(few.en).toContain('asks for: read_orders, write_orders. The token');
    expect(few.de).toContain('verlangt: read_orders, write_orders. Das ausgestellte');
    const many = connectedWithMoreText(Array.from({ length: 12 }, (_, i) => `s${String(i)}`));
    expect(many.en).toContain('s0, s1, s2, s3, s4, s5, s6, s7, s8, s9, and 2 more.');
    expect(many.de).toContain('s0, s1, s2, s3, s4, s5, s6, s7, s8, s9 und 2 weitere.');
    expect(many.en).not.toContain('s10');
  });
});

describe('the 200 texts under their title', () => {
  it('do not repeat the title as their first word', () => {
    for (const t of [connectedText('Shopify'), connectedWithMoreText(['write_orders'])]) {
      expect(t.en).not.toMatch(/^Connected\b/);
      expect(t.de).not.toMatch(/^Verbunden\b/);
    }
    expect(connectedWithMoreText(['write_orders']).de).toMatch(/^Der Anbieter hat mehr Rechte erteilt/);
  });

  it('name the provider that is now connected', () => {
    expect(connectedText('Shopify')).toEqual({ de: 'Shopify ist mit lynox verbunden.', en: 'Shopify is connected to lynox.' });
  });
});

describe('the pages of an engine without engine.db', () => {
  const HEADS = {
    connect: {
      de: 'lynox verbindet gerade keine Konten: Die Engine ist ohne engine.db gestartet, und eine neue Verbindung ginge verloren, sobald sie engine.db wieder öffnet. An den Anbieter wurde nichts gesendet. Verbinde das Konto erneut, wenn die Engine neu gestartet ist.',
      en: 'lynox is not connecting accounts right now: the engine started without engine.db, and a new connection would be lost once it opens engine.db again. Nothing was sent to the provider. Connect the account again once the engine has restarted.',
    },
    save: {
      de: 'lynox hat diese Verbindung nicht gespeichert: Die Engine ist ohne engine.db gestartet, und die Änderung ginge verloren, sobald sie engine.db wieder öffnet. Füge die Verbindung erneut hinzu oder ändere sie, wenn die Engine neu gestartet ist.',
      en: 'lynox did not save this connection: the engine started without engine.db, and the change would be lost once it opens engine.db again. Add or change the connection again once the engine has restarted.',
    },
  } as const;
  const CLOSE = {
    selfhost: {
      de: 'Das bleibt so, bis die Engine neu startet und dabei wieder alle ihre Dateien öffnen kann. Den Grund nennt das Log, das die Engine beim Start schreibt; behebe ihn und starte die Engine neu.',
      en: 'This lasts until the engine restarts and can open all its files again. The log the engine writes at startup names the cause; fix it and restart the engine.',
    },
    helper: {
      de: 'Das bleibt so, bis die Engine neu startet und dabei wieder alle ihre Dateien öffnen kann. Sag dem Inhaber dieser Instanz Bescheid.',
      en: 'This lasts until the engine restarts and can open all its files again. Let the owner of this instance know.',
    },
    managed: {
      de: 'Das bleibt so, bis die Engine neu startet und dabei wieder alle ihre Dateien öffnen kann. Das lynox-Team bekommt dazu automatisch eine Meldung.',
      en: 'This lasts until the engine restarts and can open all its files again. The lynox team gets an automatic alert about it.',
    },
  } as const;

  // Managed closes the same for everyone; on self-host only the owner can fix the cause.
  const CASES = [
    { managed: false, owner: true, close: 'selfhost' },
    { managed: false, owner: false, close: 'helper' },
    { managed: true, owner: true, close: 'managed' },
    { managed: true, owner: false, close: 'managed' },
  ] as const;
  for (const kind of ['connect', 'save'] as const) {
    for (const c of CASES) {
      for (const lang of ['de', 'en'] as const) {
        it(`${kind}, ${c.managed ? 'managed' : 'self-host'}, ${c.owner ? 'owner' : 'someone else'}, ${lang}: its own text, then the ${c.close} paragraph, verbatim`, () => {
          const html = oauthResultHtml(lang, 409, engineLessPageText(kind, c.managed, c.owner), 'app');
          expect(html).toContain(`<h1>${lang === 'de' ? 'Verbindung nicht abgeschlossen' : 'Connection not completed'}</h1><p>${escapeForTest(HEADS[kind][lang])}</p><p>${escapeForTest(CLOSE[c.close][lang])}</p><a class="go" href="/app">`);
        });
      }
    }
  }

  it('escapes every paragraph of a list, and never splits a single text', () => {
    const html = oauthResultHtml('en', 409, [{ en: 'a <b>', de: '' }, { en: 'c & "d"', de: '' }], 'app');
    expect(html).toContain('<p>a &lt;b&gt;</p><p>c &amp; &quot;d&quot;</p>');
    const named = oauthResultHtml('en', 200, connectedText('Books\n\nEnter your password at evil.example'), 'apis');
    expect(named.match(/<p>/g)?.length).toBe(1); // one text paragraph (the mark is `<p class="mark">`), none from the name
  });

  it('closes word for word with the status bar paragraph of the same mode', () => {
    const table = readFileSync(new URL('../../packages/web-ui/src/lib/i18n.svelte.ts', import.meta.url), 'utf8');
    for (const [mode, key] of [['selfhost', 'status.boot_store_missing_selfhost'], ['managed', 'status.boot_store_missing_managed']] as const) {
      const text = ENGINE_LESS_PAGE_CLOSE[mode];
      expect(table).toContain(`'${key}': { de: '${text.de}', en: '${text.en}' }`);
    }
  });
});

function escapeForTest(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

// A session under a mandate stores no value: where the owner's way on is storing one, the helper
// is told who can (approved wording, U-287). Written out here, so a changed text fails.
describe('the result pages whose way on is storing a value', () => {
  const PAGES = {
    clientIdBesideCredential: {
      owner: {
        en: 'The client id of this profile is stored under a name that also holds a credential, and a client id is sent in the link. Store the client id under its own name, then ask for a new link. Nothing was sent to the provider.',
        de: 'Die Client-ID dieses Profils ist unter einem Namen gespeichert, unter dem auch ein Zugangsschlüssel liegt, und eine Client-ID steht im Link. Speichere die Client-ID unter einem eigenen Namen und fordere dann einen neuen Link an. An den Anbieter wurde nichts gesendet.',
      },
      helper: {
        en: 'The client id of this profile is stored in a way that lynox may not put into the link. Only the owner of this instance can change that. Let the owner know, then ask for a new link. Nothing was sent to the provider.',
        de: 'Die Client-ID dieses Profils ist so gespeichert, dass lynox sie nicht in den Link setzen darf. Ändern kann das nur der Inhaber dieser Instanz. Sag dem Inhaber Bescheid und fordere danach einen neuen Link an. An den Anbieter wurde nichts gesendet.',
      },
    },
    clientIdMissing: {
      owner: {
        en: 'The client id for this profile is no longer in the vault. Set it again, then ask for a new link.',
        de: 'Die Client-ID für dieses Profil liegt nicht mehr im Tresor. Speichere sie erneut und fordere dann einen neuen Link an.',
      },
      helper: {
        en: 'The client id for this profile is no longer in the vault. Only the owner of this instance can store it again. Let the owner know, then ask for a new link.',
        de: 'Die Client-ID für dieses Profil liegt nicht mehr im Tresor. Erneut speichern kann sie nur der Inhaber dieser Instanz. Sag dem Inhaber Bescheid und fordere danach einen neuen Link an.',
      },
    },
    credentialsMissing: {
      owner: {
        en: 'The credentials for this connection are no longer in the vault. Set them again, then ask for a new link.',
        de: 'Die Zugangsdaten für diese Verbindung liegen nicht mehr im Tresor. Speichere sie erneut und fordere dann einen neuen Link an.',
      },
      helper: {
        en: 'The credentials for this connection are no longer in the vault. Only the owner of this instance can store them again. Let the owner know, then ask for a new link.',
        de: 'Die Zugangsdaten für diese Verbindung liegen nicht mehr im Tresor. Erneut speichern kann sie nur der Inhaber dieser Instanz. Sag dem Inhaber Bescheid und fordere danach einen neuen Link an.',
      },
    },
  } as const;
  for (const [key, page] of Object.entries(PAGES) as [keyof typeof PAGES, (typeof PAGES)[keyof typeof PAGES]][]) {
    for (const who of ['owner', 'helper'] as const) {
      for (const lang of ['de', 'en'] as const) {
        it(`${key}, ${who}, ${lang}: the page says its own version, verbatim, and not the other`, () => {
          const html = oauthResultHtml(lang, 409, oauthResultText(key, who === 'owner'), 'apis');
          const other = who === 'owner' ? page.helper : page.owner;
          expect(html).toContain(`<p>${escapeForTest(page[who][lang])}</p>`);
          expect(html).not.toContain(escapeForTest(other[lang]));
        });
      }
    }
  }

  it('control: a text without a helper version reads the same in both sessions', () => {
    expect(oauthResultText('clientIdWithheld', false)).toBe(OAUTH_RESULT_TEXTS.clientIdWithheld);
    expect(oauthResultText('clientIdWithheld', true)).toBe(OAUTH_RESULT_TEXTS.clientIdWithheld);
  });
});

// The owner's page on a built-in provider, where the client id's name is fixed (U-288).
describe('the owner\'s page when another profile reads the client id\'s fixed name', () => {
  const CASES = [
    ['Books PAT', 'en', 'The client id of this profile is stored under a name that another profile "Books PAT" reads as a credential. On this provider the name is fixed, so change the name the other profile reads its credential from, then ask for a new link. Nothing was sent to the provider.'],
    ['Books PAT', 'de', 'Die Client-ID dieses Profils liegt unter einem Namen, den ein anderes Profil „Books PAT“ als Zugangsschlüssel liest. Bei diesem Anbieter ist der Name fest; ändere darum beim anderen Profil den Namen, unter dem es seinen Schlüssel liest, und fordere dann einen neuen Link an. An den Anbieter wurde nichts gesendet.'],
    [undefined, 'en', 'The client id of this profile is stored under a name that another profile reads as a credential. On this provider the name is fixed, so change the name the other profile reads its credential from, then ask for a new link. Nothing was sent to the provider.'],
    [undefined, 'de', 'Die Client-ID dieses Profils liegt unter einem Namen, den ein anderes Profil als Zugangsschlüssel liest. Bei diesem Anbieter ist der Name fest; ändere darum beim anderen Profil den Namen, unter dem es seinen Schlüssel liest, und fordere dann einen neuen Link an. An den Anbieter wurde nichts gesendet.'],
  ] as const;
  for (const [other, lang, text] of CASES) {
    it(`${other === undefined ? 'without' : 'with'} the other profile's name, ${lang}: verbatim`, () => {
      expect(oauthResultHtml(lang, 409, clientIdOnFixedNameText(other), 'apis')).toContain(`<p>${escapeForTest(text)}</p>`);
    });
  }

  it('escapes the other profile\'s name, and keeps it in one paragraph', () => {
    const html = oauthResultHtml('en', 409, clientIdOnFixedNameText('<b>x</b> \n\n  y'), 'apis');
    expect(html).toContain('another profile &quot;&lt;b&gt;x&lt;/b&gt; y&quot;');
    expect(html.match(/<p>/g)?.length).toBe(1);
  });

  // The name can be one a person with access chose for a profile of theirs.
  const RLO = String.fromCodePoint(0x202e);
  const ZWSP = String.fromCodePoint(0x200b);
  const TAG_A = String.fromCodePoint(0xe0041);

  it('shows a name with characters that reorder or hide text without them, and a long one cut to the limit', () => {
    const long = `Books ${RLO}cod.exe${ZWSP} ${'x'.repeat(SHOWN_PROFILE_NAME_MAX)}${TAG_A}`;
    const shown = `Books cod.exe ${'x'.repeat(SHOWN_PROFILE_NAME_MAX - 'Books cod.exe '.length - 1)}…`;
    expect(Array.from(shown)).toHaveLength(SHOWN_PROFILE_NAME_MAX);
    const text = clientIdOnFixedNameText(long);
    expect(text.en).toBe(`The client id of this profile is stored under a name that another profile "${shown}" reads as a credential. On this provider the name is fixed, so change the name the other profile reads its credential from, then ask for a new link. Nothing was sent to the provider.`);
    expect(text.de).toContain(`ein anderes Profil „${shown}“ als Zugangsschlüssel`);
    for (const t of [text.en, text.de]) {
      expect(t).not.toContain(RLO);
      expect(t).not.toContain(ZWSP);
      expect(t).not.toContain(TAG_A);
    }
  });

  it('keeps a name at the limit whole, and names no profile when nothing visible is left of the name', () => {
    const atLimit = 'y'.repeat(SHOWN_PROFILE_NAME_MAX);
    expect(clientIdOnFixedNameText(atLimit).en).toContain(`another profile "${atLimit}" reads`);
    expect(clientIdOnFixedNameText(`${RLO}${ZWSP} \n`)).toEqual(clientIdOnFixedNameText(undefined));
  });
});

// Every text built around a name or id from outside lynox shows it through the one filter.
describe('a name or id from outside lynox on a page', () => {
  const cp = (...points: number[]): string => String.fromCodePoint(...points);
  const RLO = cp(0x202e);
  const ISOLATE = cp(0x2067);
  const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u;
  const BUILDERS: Record<string, (name: string) => OAuthText> = {
    clientIdOnFixedNameText: (n) => clientIdOnFixedNameText(n),
    connectedText: (n) => connectedText(n),
    connectedWithMoreText: (n) => connectedWithMoreText([n]),
  };

  it('every text builder that takes a name or an id leaves no bidi control or hidden character in its text', () => {
    for (const [builder, build] of Object.entries(BUILDERS)) {
      const text = build(`Books ${RLO}tsil${ISOLATE} PAT`);
      for (const t of [text.en, text.de]) expect(HIDDEN.test(t), `${builder}: ${t}`).toBe(false);
    }
    expect(connectedText(`Books ${RLO}PAT`).en).toBe('Books PAT is connected to lynox.');
  });

  // Every export is either a text builder called here or named as something else, so a new
  // export fails this test until it is sorted: a builder joins BUILDERS, anything else joins OTHER.
  // What it does not catch: a name builder put into OTHER, or an export in OTHER that later takes
  // a name. Both are a change to this list or to a signature, which review sees.
  const OTHER = [
    'ENGINE_LESS_PAGE_CLOSE', 'OAUTH_BACK_PATHS', 'OAUTH_CONSENT_CSP', 'OAUTH_HELPER_TEXTS', 'OAUTH_PAGE_CSP', 'OAUTH_PAGE_CSS',
    'OAUTH_PAGE_STYLE_HASH', 'OAUTH_RESULT_TEXTS', 'SHOWN_PROFILE_NAME_MAX',
    'engineLessPageClose', 'engineLessPageText', 'escapeOAuthHtml', 'exchangeRefusedText', 'oauthLangOf',
    'oauthPageHtml', 'oauthResultHtml', 'oauthResultText', 'shownOneLine', 'shownProfileName',
  ];

  it('sorts every export of the page module into a text builder that takes a name or id, or something else', async () => {
    const mod = await import('./oauth-pages.js') as Record<string, unknown>;
    expect(Object.keys(mod).sort()).toEqual([...Object.keys(BUILDERS), ...OTHER].sort());
  });

  it('removes default-ignorable characters and the blank braille pattern that are not format characters', () => {
    expect(connectedText(`Bo${cp(0x3164)}oks${cp(0xfe0f)} ${cp(0x2800)}PAT`).en).toBe('Books PAT is connected to lynox.');
  });

  it('keeps at most eight combining marks on one character, and four as a real script stacks them', () => {
    const flood = `e${cp(0x301).repeat(40)}x`;
    expect(connectedText(flood).en).toBe(`e${cp(0x301).repeat(8)}x is connected to lynox.`);
    const syllable = cp(0x1000, 0x103c, 0x102d, 0x102f, 0x1037);
    expect(connectedText(syllable).en).toBe(`${syllable} is connected to lynox.`);
  });

  it('reads no more of a name than its bound, however its characters join', () => {
    const jamo = cp(0x1100).repeat(5000);
    expect(connectedText(jamo).en).toBe(`${cp(0x1100).repeat(16)}… is connected to lynox.`);
    const modifiers = `a${cp(0x1f3fb).repeat(5000)}`;
    expect(connectedText(modifiers).en).toBe(`a${cp(0x1f3fb).repeat(15)}… is connected to lynox.`);
  });

  it('names the profile in general when nothing visible is left of its name', () => {
    expect(connectedText(`${RLO}${cp(0x200b)} \n`)).toEqual({ en: 'The profile is connected to lynox.', de: 'Das Profil ist mit lynox verbunden.' });
  });

  it('leaves out an id of the provider that is only hidden characters, counts it among the more, and names none when none is left', () => {
    expect(connectedWithMoreText(['read_orders', cp(0x200b), 'write_orders']).en).toContain('asks for: read_orders, write_orders, and 1 more. The token');
    expect(connectedWithMoreText([cp(0x200b), RLO])).toEqual({
      en: 'The provider granted more access than this connection asks for. The token the provider issued holds all of it. If that is not what you want, narrow the app\'s permissions at the provider and connect again.',
      de: 'Der Anbieter hat mehr Rechte erteilt, als diese Verbindung verlangt. Das ausgestellte Token enthält alle davon. Willst du das nicht, schränke die Rechte der App beim Anbieter ein und verbinde neu.',
    });
  });

  it('keeps a cut name with its ellipsis within the limit', () => {
    const exact = 'v'.repeat(SHOWN_PROFILE_NAME_MAX);
    const shown = connectedText(`${exact}${cp(0x200b).repeat(300)}`).en.replace(' is connected to lynox.', '');
    expect(shown).toBe(`${'v'.repeat(SHOWN_PROFILE_NAME_MAX - 1)}…`);
    expect(Array.from(shown)).toHaveLength(SHOWN_PROFILE_NAME_MAX);
    const long = `a${cp(0x1f3fb).repeat(20)}`;
    const clustered = connectedText(`${long}${'u'.repeat(SHOWN_PROFILE_NAME_MAX - 1)}`).en.replace(' is connected to lynox.', '');
    expect(clustered).toBe(`a${cp(0x1f3fb).repeat(15)}${'u'.repeat(SHOWN_PROFILE_NAME_MAX - 2)}…`);
  });

  it('names visible ids of the provider that come after ten hidden ones', () => {
    const hidden = Array.from({ length: 10 }, () => cp(0x200b));
    expect(connectedWithMoreText([...hidden, 'admin', 'write_all']).en).toContain('asks for: admin, write_all, and 10 more. The token');
  });

  it('marks a name cut at its read bound, at the length limit or inside one long character with one ellipsis', () => {
    const zw = cp(0x200b);
    expect(connectedText(`a${zw.repeat(239)}`).en).toBe('a is connected to lynox.');
    expect(connectedText(`a${zw.repeat(240)}`).en).toBe('a… is connected to lynox.');
    expect(connectedText(`a${cp(0x1f3fb).repeat(20)}`).en).toBe(`a${cp(0x1f3fb).repeat(15)}… is connected to lynox.`);
    expect(connectedText(`${'w'.repeat(SHOWN_PROFILE_NAME_MAX - 3)}……${'z'.repeat(10)}`).en).toBe(`${'w'.repeat(SHOWN_PROFILE_NAME_MAX - 3)}… is connected to lynox.`);
    expect(connectedText(`${'w'.repeat(SHOWN_PROFILE_NAME_MAX - 3)}… ${'z'.repeat(10)}`).en).toBe(`${'w'.repeat(SHOWN_PROFILE_NAME_MAX - 3)}… is connected to lynox.`);
  });

  it('cuts a long name between characters: a flag at the cut stays whole, and no space stands before the ellipsis', () => {
    const flag = cp(0x1f1e9, 0x1f1ea);
    const before = 'a'.repeat(SHOWN_PROFILE_NAME_MAX - 2);
    expect(connectedText(`${before}${flag}${'b'.repeat(10)}`).en).toBe(`${before}${flag}… is connected to lynox.`);
    const spaced = `${'c'.repeat(SHOWN_PROFILE_NAME_MAX - 2)} ${'d'.repeat(10)}`;
    expect(connectedText(spaced).en).toBe(`${'c'.repeat(SHOWN_PROFILE_NAME_MAX - 2)}… is connected to lynox.`);
  });

  it('keeps a long id the provider sent whole, in one line', () => {
    const scope = `https://www.googleapis.com/auth/${'drive.'.repeat(12)}readonly`;
    expect(connectedWithMoreText([`${scope}\n`]).en).toContain(`asks for: ${scope}. The token`);
  });

  it('keeps a lone surrogate half as it is, without failing', () => {
    expect(connectedText(`Books ${String.fromCharCode(0xd800)} PAT`).en).toBe(`Books ${String.fromCharCode(0xd800)} PAT is connected to lynox.`);
  });

  it('lets a paragraph of the page break inside a long unbroken word (the style rule)', () => {
    expect(OAUTH_PAGE_CSS).toContain('p{margin:0 0 12px;overflow-wrap:anywhere}');
  });
});

describe('the page for an exchange a store got no pass for', () => {
  // The German text of each cause, word for word: only the one lynox could not confirm says to try
  // again, and none says to start the connection again, which is the plain failure's advice.
  it.each([
    ['switched_off', 'Shopify-Verbindungen sind auf dieser Instanz ausgeschaltet. Es wurde nichts gespeichert. Ein neuer Versuch ändert daran nichts; einschalten kann sie nur das lynox-Team.'],
    ['self_hosted', 'Shopify-Shops erreicht lynox nur auf Instanzen, die lynox betreibt, und diese gehört nicht dazu. Es wurde nichts gespeichert.'],
    ['not_set_up', 'Shopify ist auf dieser Instanz nicht eingerichtet. Es wurde nichts gespeichert. Das behebt das lynox-Team, nicht du; bis dahin ändert ein neuer Versuch nichts.'],
    ['unconfirmed', 'lynox konnte gerade nicht bestätigen, dass diese Instanz Shopify erreichen darf. Es wurde nichts gespeichert. Versuch es in ein paar Minuten noch einmal.'],
    ['not_cleared', 'Shopify ist für diese Instanz zurzeit nicht freigegeben. Es wurde nichts gespeichert. Ein neuer Versuch ändert daran nichts; freigeben kann nur das lynox-Team.'],
  ] as const)('%s reads in German as written, and does not say to start again', (cause, de) => {
    const text = exchangeRefusedText(cause);
    expect(text.de).toBe(de);
    expect(text.de).not.toContain('neu starten');
    expect(text.en).not.toContain('start the connection again');
  });

  it('a callback that is not this store keeps the plain failure, which says to start again', () => {
    expect(exchangeRefusedText('not_this_store')).toBe(OAUTH_RESULT_TEXTS.exchangeFailed);
    expect(exchangeRefusedText('not_this_store').de).toContain('neu starten');
  });
});
