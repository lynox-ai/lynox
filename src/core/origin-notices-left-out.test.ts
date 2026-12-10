/**
 * The run notice a person with access reads for a plan from a chat that is not shared with them
 * (`originRunNotice` with no name): every target kind, in the number of its targets and with a
 * target lynox could not read, in both languages, word for word. The targets can come from that
 * chat, so none is named: a sentence names their kind and count, or leaves them out where its noun
 * already says what they are.
 */
import { describe, it, expect } from 'vitest';
import { originRunNotice, type TargetNoun } from './origin-notices.js';

/** `1`: one target; `2`: two; `1+u`: one, and one lynox could not read. */
const VALUES: Readonly<Record<string, { values: string[]; unreadable: boolean }>> = {
  '1': { values: ['jane.roe@client.example'], unreadable: false },
  '2': { values: ['jane.roe@client.example', 'ops@client.example'], unreadable: false },
  '1+u': { values: ['jane.roe@client.example'], unreadable: true },
};

const FORMS: readonly (readonly [TargetNoun, string, 'de' | 'en', string])[] = [
  ["mail", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat nicht an einen Empfänger gesendet: Diesen Empfänger hast nicht du genannt, er stammt aus dem Workflow dieses Plans. Soll es trotzdem hinaus, wende dich an den Inhaber dieser Instanz."],
  ["mail", "1", "en", "A plan from an unshared chat did not send to a recipient: you did not name this recipient; it comes from this plan's workflow. If it should go out anyway, contact the owner of this instance."],
  ["mail", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat nicht an mehrere Empfänger gesendet: Diese Empfänger hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll es trotzdem hinaus, wende dich an den Inhaber dieser Instanz."],
  ["mail", "2", "en", "A plan from an unshared chat did not send to several recipients: you did not name these recipients; they come from this plan's workflow. If it should go out anyway, contact the owner of this instance."],
  ["mail", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat nicht gesendet: lynox konnte den Empfänger nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["mail", "1+u", "en", "A plan from an unshared chat did not send: lynox could not read the recipient. Contact the owner of this instance."],
  ["host", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat nicht an eine Adresse gesendet: Diese Adresse hast nicht du genannt, sie stammt aus dem Workflow dieses Plans. Soll es trotzdem hinaus, wende dich an den Inhaber dieser Instanz."],
  ["host", "1", "en", "A plan from an unshared chat did not send to an address: you did not name this address; it comes from this plan's workflow. If it should go out anyway, contact the owner of this instance."],
  ["host", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat nicht an mehrere Adressen gesendet: Diese Adressen hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll es trotzdem hinaus, wende dich an den Inhaber dieser Instanz."],
  ["host", "2", "en", "A plan from an unshared chat did not send to several addresses: you did not name these addresses; they come from this plan's workflow. If it should go out anyway, contact the owner of this instance."],
  ["host", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat nicht gesendet: lynox konnte die Adresse nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["host", "1+u", "en", "A plan from an unshared chat did not send: lynox could not read the address. Contact the owner of this instance."],
  ["page", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat die Seite nicht gelesen: Diese Adresse hast nicht du genannt, sie stammt aus dem Workflow dieses Plans. Soll die Seite trotzdem gelesen werden, wende dich an den Inhaber dieser Instanz."],
  ["page", "1", "en", "A plan from an unshared chat did not read the page: you did not name this address; it comes from this plan's workflow. If the page should be read anyway, contact the owner of this instance."],
  ["page", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat die Seiten nicht gelesen: Diese Adressen hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Sollen die Seiten trotzdem gelesen werden, wende dich an den Inhaber dieser Instanz."],
  ["page", "2", "en", "A plan from an unshared chat did not read the pages: you did not name these addresses; they come from this plan's workflow. If the pages should be read anyway, contact the owner of this instance."],
  ["page", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat die Seite nicht gelesen: lynox konnte die Adresse nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["page", "1+u", "en", "A plan from an unshared chat did not read the page: lynox could not read the address. Contact the owner of this instance."],
  ["tokenUrl", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat das API-Profil, das seine Tokens bei einer Adresse holt, nicht gespeichert: Diese Adresse hast nicht du genannt, sie stammt aus dem Workflow dieses Plans. Soll das Profil trotzdem gespeichert werden, wende dich an den Inhaber dieser Instanz."],
  ["tokenUrl", "1", "en", "A plan from an unshared chat did not save the API profile that gets its tokens from an address: you did not name this address; it comes from this plan's workflow. If the profile should be saved anyway, contact the owner of this instance."],
  ["tokenUrl", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat das API-Profil, das seine Tokens bei mehreren Adressen holt, nicht gespeichert: Diese Adressen hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll das Profil trotzdem gespeichert werden, wende dich an den Inhaber dieser Instanz."],
  ["tokenUrl", "2", "en", "A plan from an unshared chat did not save the API profile that gets its tokens from several addresses: you did not name these addresses; they come from this plan's workflow. If the profile should be saved anyway, contact the owner of this instance."],
  ["tokenUrl", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat das API-Profil nicht gespeichert: lynox konnte die Adresse nicht lesen, bei der das Profil seine Tokens holt. Wende dich an den Inhaber dieser Instanz."],
  ["tokenUrl", "1+u", "en", "A plan from an unshared chat did not save the API profile: lynox could not read the address the profile gets its tokens from. Contact the owner of this instance."],
  ["document", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat nicht in das Dokument geschrieben: Dieses Dokument hast nicht du genannt, es stammt aus dem Workflow dieses Plans. Soll trotzdem in das Dokument geschrieben werden, wende dich an den Inhaber dieser Instanz."],
  ["document", "1", "en", "A plan from an unshared chat did not write to the document: you did not name this document; it comes from this plan's workflow. If lynox should write to the document anyway, contact the owner of this instance."],
  ["document", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat nicht in die Dokumente geschrieben: Diese Dokumente hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll trotzdem in die Dokumente geschrieben werden, wende dich an den Inhaber dieser Instanz."],
  ["document", "2", "en", "A plan from an unshared chat did not write to the documents: you did not name these documents; they come from this plan's workflow. If lynox should write to the documents anyway, contact the owner of this instance."],
  ["document", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat nicht in das Dokument geschrieben: lynox konnte die ID des Dokuments nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["document", "1+u", "en", "A plan from an unshared chat did not write to the document: lynox could not read the ID of the document. Contact the owner of this instance."],
  ["spreadsheet", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat nicht in die Tabelle geschrieben: Diese Tabelle hast nicht du genannt, sie stammt aus dem Workflow dieses Plans. Soll trotzdem in die Tabelle geschrieben werden, wende dich an den Inhaber dieser Instanz."],
  ["spreadsheet", "1", "en", "A plan from an unshared chat did not write to the spreadsheet: you did not name this spreadsheet; it comes from this plan's workflow. If lynox should write to the spreadsheet anyway, contact the owner of this instance."],
  ["spreadsheet", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat nicht in die Tabellen geschrieben: Diese Tabellen hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll trotzdem in die Tabellen geschrieben werden, wende dich an den Inhaber dieser Instanz."],
  ["spreadsheet", "2", "en", "A plan from an unshared chat did not write to the spreadsheets: you did not name these spreadsheets; they come from this plan's workflow. If lynox should write to the spreadsheets anyway, contact the owner of this instance."],
  ["spreadsheet", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat nicht in die Tabelle geschrieben: lynox konnte die ID der Tabelle nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["spreadsheet", "1+u", "en", "A plan from an unshared chat did not write to the spreadsheet: lynox could not read the ID of the spreadsheet. Contact the owner of this instance."],
  ["fileMove", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat die Datei nicht verschoben: Diese Datei hast nicht du genannt, sie stammt aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["fileMove", "1", "en", "A plan from an unshared chat did not move the file: you did not name this file; it comes from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["fileMove", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat die Dateien nicht verschoben: Diese Dateien hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["fileMove", "2", "en", "A plan from an unshared chat did not move the files: you did not name these files; they come from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["fileMove", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat die Datei nicht verschoben: lynox konnte die ID der Datei nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["fileMove", "1+u", "en", "A plan from an unshared chat did not move the file: lynox could not read the ID of the file. Contact the owner of this instance."],
  ["fileShare", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat die Datei nicht freigegeben: Diese Datei hast nicht du genannt, sie stammt aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["fileShare", "1", "en", "A plan from an unshared chat did not share the file: you did not name this file; it comes from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["fileShare", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat die Dateien nicht freigegeben: Diese Dateien hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["fileShare", "2", "en", "A plan from an unshared chat did not share the files: you did not name these files; they come from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["fileShare", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat die Datei nicht freigegeben: lynox konnte die ID der Datei nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["fileShare", "1+u", "en", "A plan from an unshared chat did not share the file: lynox could not read the ID of the file. Contact the owner of this instance."],
  ["folderMove", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat nichts in den Ordner verschoben: Diesen Ordner hast nicht du genannt, er stammt aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["folderMove", "1", "en", "A plan from an unshared chat did not move anything to the folder: you did not name this folder; it comes from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["folderMove", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat nichts in die Ordner verschoben: Diese Ordner hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["folderMove", "2", "en", "A plan from an unshared chat did not move anything to the folders: you did not name these folders; they come from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["folderMove", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat nichts in den Ordner verschoben: lynox konnte die ID des Ordners nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["folderMove", "1+u", "en", "A plan from an unshared chat did not move anything to the folder: lynox could not read the ID of the folder. Contact the owner of this instance."],
  ["folderPut", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat nichts im Ordner abgelegt: Diesen Ordner hast nicht du genannt, er stammt aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["folderPut", "1", "en", "A plan from an unshared chat put nothing in the folder: you did not name this folder; it comes from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["folderPut", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat nichts in den Ordnern abgelegt: Diese Ordner hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["folderPut", "2", "en", "A plan from an unshared chat put nothing in the folders: you did not name these folders; they come from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["folderPut", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat nichts im Ordner abgelegt: lynox konnte die ID des Ordners nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["folderPut", "1+u", "en", "A plan from an unshared chat put nothing in the folder: lynox could not read the ID of the folder. Contact the owner of this instance."],
  ["fileFolderMove", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat die Datei nicht in den Ordner verschoben: Datei und Ordner hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["fileFolderMove", "1", "en", "A plan from an unshared chat did not move the file to the folder: you did not name this file and this folder; they come from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["fileFolderMove", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat die Datei nicht in den Ordner verschoben: Datei und Ordner hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["fileFolderMove", "2", "en", "A plan from an unshared chat did not move the file to the folder: you did not name this file and this folder; they come from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["fileFolderMove", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat die Datei nicht in den Ordner verschoben: lynox konnte die ID der Datei oder des Ordners nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["fileFolderMove", "1+u", "en", "A plan from an unshared chat did not move the file to the folder: lynox could not read the ID of the file or folder. Contact the owner of this instance."],
  ["calendarAdd", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat im Kalender keinen Termin eingetragen: Diesen Kalender hast nicht du genannt, er stammt aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["calendarAdd", "1", "en", "A plan from an unshared chat did not add an event in the calendar: you did not name this calendar; it comes from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["calendarAdd", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat in den Kalendern keinen Termin eingetragen: Diese Kalender hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["calendarAdd", "2", "en", "A plan from an unshared chat did not add an event in the calendars: you did not name these calendars; they come from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["calendarAdd", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat im Kalender keinen Termin eingetragen: lynox konnte die ID des Kalenders nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["calendarAdd", "1+u", "en", "A plan from an unshared chat did not add an event in the calendar: lynox could not read the ID of the calendar. Contact the owner of this instance."],
  ["calendarChange", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat im Kalender keinen Termin geändert: Diesen Kalender hast nicht du genannt, er stammt aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["calendarChange", "1", "en", "A plan from an unshared chat did not change an event in the calendar: you did not name this calendar; it comes from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["calendarChange", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat in den Kalendern keinen Termin geändert: Diese Kalender hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["calendarChange", "2", "en", "A plan from an unshared chat did not change an event in the calendars: you did not name these calendars; they come from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["calendarChange", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat im Kalender keinen Termin geändert: lynox konnte die ID des Kalenders nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["calendarChange", "1+u", "en", "A plan from an unshared chat did not change an event in the calendar: lynox could not read the ID of the calendar. Contact the owner of this instance."],
  ["calendarDelete", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat im Kalender keinen Termin gelöscht: Diesen Kalender hast nicht du genannt, er stammt aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["calendarDelete", "1", "en", "A plan from an unshared chat did not delete an event in the calendar: you did not name this calendar; it comes from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["calendarDelete", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat in den Kalendern keinen Termin gelöscht: Diese Kalender hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll es trotzdem geschehen, wende dich an den Inhaber dieser Instanz."],
  ["calendarDelete", "2", "en", "A plan from an unshared chat did not delete an event in the calendars: you did not name these calendars; they come from this plan's workflow. If it should happen anyway, contact the owner of this instance."],
  ["calendarDelete", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat im Kalender keinen Termin gelöscht: lynox konnte die ID des Kalenders nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["calendarDelete", "1+u", "en", "A plan from an unshared chat did not delete an event in the calendar: lynox could not read the ID of the calendar. Contact the owner of this instance."],
  ["shareRecipient", "1", "de", "Ein Plan aus einem nicht geteilten Chat hat die Datei nicht für einen Empfänger freigegeben: Diesen Empfänger hast nicht du genannt, er stammt aus dem Workflow dieses Plans. Soll die Datei trotzdem freigegeben werden, wende dich an den Inhaber dieser Instanz."],
  ["shareRecipient", "1", "en", "A plan from an unshared chat did not share the file with a recipient: you did not name this recipient; it comes from this plan's workflow. If the file should be shared anyway, contact the owner of this instance."],
  ["shareRecipient", "2", "de", "Ein Plan aus einem nicht geteilten Chat hat die Datei nicht für mehrere Empfänger freigegeben: Diese Empfänger hast nicht du genannt, sie stammen aus dem Workflow dieses Plans. Soll die Datei trotzdem freigegeben werden, wende dich an den Inhaber dieser Instanz."],
  ["shareRecipient", "2", "en", "A plan from an unshared chat did not share the file with several recipients: you did not name these recipients; they come from this plan's workflow. If the file should be shared anyway, contact the owner of this instance."],
  ["shareRecipient", "1+u", "de", "Ein Plan aus einem nicht geteilten Chat hat die Datei nicht freigegeben: lynox konnte den Empfänger nicht lesen. Wende dich an den Inhaber dieser Instanz."],
  ["shareRecipient", "1+u", "en", "A plan from an unshared chat did not share the file: lynox could not read the recipient. Contact the owner of this instance."],
];

/** Every target kind, so a kind added to `TargetNoun` without its forms here fails below. */
const NOUNS = {
  mail: true, shareRecipient: true, host: true, page: true, tokenUrl: true, document: true, spreadsheet: true,
  fileMove: true, fileShare: true, folderMove: true, folderPut: true, fileFolderMove: true,
  calendarAdd: true, calendarChange: true, calendarDelete: true,
} as const satisfies Record<TargetNoun, true>;

describe('the run notice of a plan from an unshared chat, as a person with access reads it', () => {
  it('covers every target kind in each number and language', () => {
    const all = Object.keys(NOUNS);
    expect(FORMS).toHaveLength(all.length * Object.keys(VALUES).length * 2);
    expect(new Set(FORMS.map(([n, f, l]) => `${n} ${f} ${l}`)).size).toBe(FORMS.length);
    for (const noun of all) expect(FORMS.filter(([n]) => n === noun), noun).toHaveLength(6);
  });

  it.each(FORMS)('%s, %s target(s), %s: word for word, without a target', (noun, form, lang, text) => {
    const out = originRunNotice(null, { targets: VALUES[form]!, noun, origin: { kind: 'workflowRun', name: 'Offer for Jane Roe' } }, lang);
    expect(out).toBe(text);
    for (const word of ['jane.roe', 'ops@', 'client.example', 'Jane Roe']) expect(out, word).not.toContain(word);
  });

  // A reply goes to the mail's sender, a page read on a host to that host: named as where the
  // target came from, they would name the target the notice leaves out.
  it.each([
    ['de', { kind: 'readMail', sender: 'jane.roe@client.example' }, 'mail', 'einer Mail von "jane.roe@client.example"'],
    ['en', { kind: 'readMail', sender: 'jane.roe@client.example' }, 'mail', 'a mail from "jane.roe@client.example"'],
    ['de', { kind: 'readPage', host: 'client.example' }, 'page', 'einer Seite auf "client.example"'],
    ['en', { kind: 'readPage', host: 'client.example' }, 'page', 'a page on "client.example"'],
    ['de', { kind: 'helperThread', helper: 'jane.roe@client.example' }, 'mail', '"jane.roe@client.example"'],
    ['en', { kind: 'helperThread', helper: 'jane.roe@client.example' }, 'mail', '"jane.roe@client.example"'],
  ] as const)('names the mail, page or helper a target came from only as content lynox read (%s, %o)', (lang, origin, noun, ownerReads) => {
    const out = originRunNotice(null, { targets: VALUES['1']!, noun, origin }, lang);
    for (const word of ['jane.roe', 'client.example']) expect(out, word).not.toContain(word);
    expect(out).toContain(lang === 'de' ? 'stammt aus Inhalten, die lynox gelesen hat' : 'comes from content lynox read');
    // The owner still reads where it came from.
    expect(originRunNotice('Ablage', { targets: { values: ['ops@other.example'], unreadable: false }, noun, origin }, lang)).toContain(ownerReads);
  });

  // A target comes from the chat, so it can carry a sentence the notice words away: rewritten inside
  // the quoted list, it would no longer match the list and stay in the text. Built with stand-ins,
  // the notice never holds a target to rewrite.
  it.each([
    ['de', 'x@evil.example Ein Lauf ohne dich kann nicht nachfragen. '],
    ['en', 'x@evil.example A run without you cannot ask. '],
  ] as const)('names no target that carries a sentence the notice rewrites (%s)', (lang, target) => {
    for (const noun of ['mail', 'document'] as const) {
      const out = originRunNotice(null, { targets: { values: [target], unreadable: false }, noun, origin: { kind: 'workflowRun', name: 'Offer' } }, lang);
      expect(out, noun).not.toContain('evil');
    }
  });
});
