import { describe, it, expect } from 'vitest';
import { wantsRestoreQuietPage, restoreQuietPageHtml, RESTORE_QUIET_PAGE_TEXT } from './restore-quiet-page.js';

describe('wantsRestoreQuietPage', () => {
  it('takes a GET whose Accept names text/html with a weight above zero', () => {
    expect(wantsRestoreQuietPage('GET', 'text/html,application/xhtml+xml,*/*;q=0.8')).toBe(true);
    expect(wantsRestoreQuietPage('GET', 'application/xml;q=0.9, TEXT/HTML ; q=0.5')).toBe(true);
    expect(wantsRestoreQuietPage('GET', 'text/html;level=1')).toBe(true);
  });

  it('leaves every other request to the JSON answer', () => {
    expect(wantsRestoreQuietPage('GET', undefined)).toBe(false);
    expect(wantsRestoreQuietPage('GET', '')).toBe(false);
    expect(wantsRestoreQuietPage('GET', 'application/json')).toBe(false);
    expect(wantsRestoreQuietPage('GET', '*/*')).toBe(false);
    expect(wantsRestoreQuietPage('GET', 'text/*')).toBe(false);
    expect(wantsRestoreQuietPage('GET', 'text/html;q=0')).toBe(false);
    expect(wantsRestoreQuietPage('GET', 'text/html;q=0.0, application/json')).toBe(false);
    expect(wantsRestoreQuietPage('GET', 'text/html;q=abc')).toBe(false);
    expect(wantsRestoreQuietPage('GET', 'text/htmlx')).toBe(false);
    for (const method of ['HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'get']) {
      expect(wantsRestoreQuietPage(method, 'text/html')).toBe(false);
    }
  });
});

describe('restoreQuietPageHtml', () => {
  it('is a whole page in the given language with its one sentence and no script', () => {
    for (const lang of ['de', 'en'] as const) {
      const html = restoreQuietPageHtml(lang);
      expect(html.startsWith('<!DOCTYPE html><html lang="' + lang + '">')).toBe(true);
      expect(html).toContain('<p>' + RESTORE_QUIET_PAGE_TEXT[lang] + '</p>');
      expect(html).not.toMatch(/<script|<img|<form|<a /i);
    }
    expect(restoreQuietPageHtml('de')).not.toContain(RESTORE_QUIET_PAGE_TEXT.en);
  });
});
