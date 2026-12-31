/**
 * The owner texts about removing a store connection and moving it to another shop, word for word,
 * in each version: an instance lynox runs names lynox support as the way on, a self-hosted one
 * has no support to name and never does.
 */
import { describe, it, expect } from 'vitest';
import {
  storeErasureBackupRefusal, storeErasureHandStepText, storeErasureImportRefusal, storeErasureRestoreRefusal, storeRemovalSettingsText, storeRemovalSupportText, storeUnreadableText,
} from './containment-erasure.js';
import { shopIdHeldText, shopRebindText } from './shop-binding-text.js';
import { OAUTH_RESULT_TEXTS } from '../server/oauth-pages.js';
import { BULK_NOTICES } from './bulk-notices.js';
import { BULK_HALT_REASONS } from './bulk-ledger.js';
import { API_SETUP_DIALOG } from '../tools/dialog-text.js';
import { flattenPrompt, pv } from './prompt-value.js';

const SUPPORT = /lynox support|lynox-Support/;

describe('the refused delete of a store connection on the settings page', () => {
  it('on an instance lynox runs', () => {
    expect(storeRemovalSettingsText(true)).toBe('Removing a store connection erases what lynox holds from that store, and that is not possible here yet. Nothing was changed. To remove it, ask lynox support to erase the store\'s data.');
  });
  it('on a self-hosted instance', () => {
    expect(storeRemovalSettingsText(false)).toBe('Removing a store connection erases what lynox holds from that store, and this version cannot do that yet. Nothing was changed. The data stays on this instance until a later version can erase it.');
  });
  it('self-hosted, names no lynox support', () => {
    expect(storeRemovalSettingsText(false)).not.toMatch(SUPPORT);
  });
});

describe('the removal of a store connection while its erasure is switched off', () => {
  it('on an instance lynox runs', () => {
    expect(storeRemovalSupportText(true)).toBe('Removing a store connection erases what lynox holds from that store, and lynox cannot do that here yet. Nothing was changed. To remove the connection, ask lynox support to erase the store\'s data.');
  });
  it('on a self-hosted instance', () => {
    expect(storeRemovalSupportText(false)).toBe('Removing a store connection erases what lynox holds from that store, and this version cannot do that yet. Nothing was changed. The data stays on this instance until a later version can erase it.');
  });
  it('self-hosted, names no lynox support', () => {
    expect(storeRemovalSupportText(false)).not.toMatch(SUPPORT);
  });
});

describe('a store connection whose settings could not be read', () => {
  it('on an instance lynox runs', () => {
    expect(storeUnreadableText(true)).toBe('The settings of this store connection could not be read, so lynox cannot erase its data on its own. Nothing was changed. Ask lynox support to erase the store\'s data.');
  });
  it('on a self-hosted instance', () => {
    expect(storeUnreadableText(false)).toBe('The settings of this store connection could not be read, so lynox cannot erase its data on its own. Nothing was changed. The data stays on this instance until a later version can erase it.');
  });
  it('self-hosted, names no lynox support', () => {
    expect(storeUnreadableText(false)).not.toMatch(SUPPORT);
  });
});

describe('an erasure that kept subjects the store\'s chats wrote into', () => {
  it('on an instance lynox runs', () => {
    expect(storeErasureHandStepText(2, true)).toBe('The automatic part of the erasure is finished, but it is not complete: 2 subjects were kept because other data still uses them, and each may still carry names, aliases or details from the store. Within 30 days, ask lynox support to remove the store\'s names, aliases and details from each, giving the ids listed here.');
    expect(storeErasureHandStepText(1, true)).toBe('The automatic part of the erasure is finished, but it is not complete: 1 subject was kept because other data still uses it, and it may still carry names, aliases or details from the store. Within 30 days, ask lynox support to remove the store\'s names, aliases and details from it, giving the id listed here.');
  });
  it('on a self-hosted instance', () => {
    expect(storeErasureHandStepText(2, false)).toBe('The automatic part of the erasure is finished, but it is not complete: 2 subjects were kept because other data still uses them, and each may still carry names, aliases or details from the store. lynox cannot remove these from inside the app yet. Within 30 days, stop lynox and make a backup of its data first. Then, in your instance\'s engine.db, remove the store\'s names, aliases and details from each subject with an id listed here: in the subjects table and in its detail tables, such as people and organizations. Encrypted detail columns can only be cleared there, not read.');
    expect(storeErasureHandStepText(1, false)).toBe('The automatic part of the erasure is finished, but it is not complete: 1 subject was kept because other data still uses it, and it may still carry names, aliases or details from the store. lynox cannot remove these from inside the app yet. Within 30 days, stop lynox and make a backup of its data first. Then, in your instance\'s engine.db, remove the store\'s names, aliases and details from the subject with the id listed here: in the subjects table and in its detail tables, such as people and organizations. Encrypted detail columns can only be cleared there, not read.');
  });
  it('self-hosted, names no lynox support', () => {
    expect(storeErasureHandStepText(2, false)).not.toMatch(SUPPORT);
  });
});

describe('a migration import while a store connection is being erased', () => {
  it('on an instance lynox runs', () => {
    expect(storeErasureImportRefusal(true)).toBe('lynox is erasing the data of a store connection on this instance, and an import would replace that erasure\'s record. Nothing was imported or changed. Import again once the erasure has finished. If it does not finish, ask lynox support.');
  });
  it('on a self-hosted instance', () => {
    expect(storeErasureImportRefusal(false)).toBe('lynox is erasing the data of a store connection on this instance, and an import would replace that erasure\'s record. Nothing was imported or changed. Import again once the erasure has finished.');
  });
  it('self-hosted, names no lynox support', () => {
    expect(storeErasureImportRefusal(false)).not.toMatch(SUPPORT);
  });
});

describe('a backup restore while a store connection is being erased', () => {
  it('on an instance lynox runs', () => {
    expect(storeErasureRestoreRefusal(true)).toBe('lynox is erasing the data of a store connection on this instance, and a restore would replace that erasure\'s record. Nothing was restored or changed. Restore again once the erasure has finished. If it does not finish, ask lynox support.');
  });
  it('on a self-hosted instance', () => {
    expect(storeErasureRestoreRefusal(false)).toBe('lynox is erasing the data of a store connection on this instance, and a restore would replace that erasure\'s record. Nothing was restored or changed. Restore again once the erasure has finished.');
  });
  it('self-hosted, names no lynox support', () => {
    expect(storeErasureRestoreRefusal(false)).not.toMatch(SUPPORT);
  });
});

describe('a backup while a store connection is being erased', () => {
  it('on an instance lynox runs', () => {
    expect(storeErasureBackupRefusal(true)).toBe('lynox is erasing the data of a store connection on this instance, and a backup would carry that data on past the erasure. No backup was made. lynox makes backups again once the erasure has finished. If it does not finish, ask lynox support.');
  });
  it('on a self-hosted instance', () => {
    expect(storeErasureBackupRefusal(false)).toBe('lynox is erasing the data of a store connection on this instance, and a backup would carry that data on past the erasure. No backup was made. lynox makes backups again once the erasure has finished.');
  });
  it('self-hosted, names no lynox support', () => {
    expect(storeErasureBackupRefusal(false)).not.toMatch(SUPPORT);
  });
});

describe('a name an earlier store connection\'s data is still held under', () => {
  it('on an instance lynox runs', () => {
    expect(shopIdHeldText(true)).toBe('lynox still holds data an earlier store connection under this name read, so no shop is connected under it. Nothing was saved. Use another name, or ask lynox support to erase the store\'s data.');
  });
  it('on a self-hosted instance', () => {
    expect(shopIdHeldText(false)).toBe('lynox still holds data an earlier store connection under this name read, so no shop is connected under it. Nothing was saved. Use another name.');
  });
  it('self-hosted, names no lynox support', () => {
    expect(shopIdHeldText(false)).not.toMatch(SUPPORT);
  });
});

describe('a connection bound to one shop, asked to take another', () => {
  it('the save refusal on an instance lynox runs', () => {
    expect(shopRebindText(true)).toBe('This connection already belongs to another shop, so nothing was stored. To connect another shop, first remove the connection to the current shop in lynox. That erases what lynox holds from it. Then connect the new shop. If the connection cannot be removed yet, ask lynox support to erase the current shop\'s data.');
  });
  it('the save refusal on a self-hosted instance', () => {
    expect(shopRebindText(false)).toBe('This connection already belongs to another shop, so nothing was stored. Connect the other shop under a new name. This version cannot remove the current connection yet.');
  });
  it('the connect page on an instance lynox runs, English', () => {
    expect(OAUTH_RESULT_TEXTS.shopRebind.en).toBe('This connection already belongs to another shop, so nothing was stored. To connect another shop, first remove the connection to the current shop in lynox. That erases what lynox holds from it. Then connect the new shop. If the connection cannot be removed yet, ask lynox support to erase the current shop\'s data.');
  });
  it('the connect page on an instance lynox runs, German', () => {
    expect(OAUTH_RESULT_TEXTS.shopRebind.de).toBe('Diese Verbindung gehört schon zu einem anderen Shop, darum wurde nichts gespeichert. Um einen anderen Shop zu verbinden, entferne zuerst die Verbindung zum bisherigen Shop in lynox. Dabei wird gelöscht, was lynox aus ihm hat. Verbinde danach den neuen Shop. Lässt sich die Verbindung noch nicht entfernen, bitte den lynox-Support, die Daten des bisherigen Shops zu löschen.');
  });
  it('the connect page on a self-hosted instance, English', () => {
    expect(OAUTH_RESULT_TEXTS.shopRebindSelf.en).toBe('This connection already belongs to another shop, so nothing was stored. Connect the other shop under a new name. This version cannot remove the current connection yet.');
  });
  it('the connect page on a self-hosted instance, German', () => {
    expect(OAUTH_RESULT_TEXTS.shopRebindSelf.de).toBe('Diese Verbindung gehört schon zu einem anderen Shop, darum wurde nichts gespeichert. Verbinde den anderen Shop unter einem neuen Namen. Die bisherige Verbindung lässt sich in dieser Version noch nicht entfernen.');
  });
  it('self-hosted, names no lynox support, in the refusal or on the page', () => {
    expect(shopRebindText(false)).not.toMatch(SUPPORT);
    expect(OAUTH_RESULT_TEXTS.shopRebindSelf.en).not.toMatch(SUPPORT);
    expect(OAUTH_RESULT_TEXTS.shopRebindSelf.de).not.toMatch(SUPPORT);
  });
});

describe('the connect page names why a store callback was refused', () => {
  it('data still held under the name, on an instance lynox runs', () => {
    expect(OAUTH_RESULT_TEXTS.shopIdHeld.en).toBe('lynox still holds data an earlier store connection under this name read, so no shop is connected under it. Nothing was saved. Use another name, or ask lynox support to erase the store\'s data.');
    expect(OAUTH_RESULT_TEXTS.shopIdHeld.de).toBe('lynox hat noch Daten, die eine frühere Shop-Verbindung mit diesem Namen gelesen hat, darum wird unter diesem Namen kein Shop verbunden. Es wurde nichts gespeichert. Verwende einen anderen Namen, oder bitte den lynox-Support, die Daten des Shops zu löschen.');
  });
  it('data still held under the name, self-hosted', () => {
    expect(OAUTH_RESULT_TEXTS.shopIdHeldSelf.en).toBe('lynox still holds data an earlier store connection under this name read, so no shop is connected under it. Nothing was saved. Use another name.');
    expect(OAUTH_RESULT_TEXTS.shopIdHeldSelf.de).toBe('lynox hat noch Daten, die eine frühere Shop-Verbindung mit diesem Namen gelesen hat, darum wird unter diesem Namen kein Shop verbunden. Es wurde nichts gespeichert. Verwende einen anderen Namen.');
  });
  it('the English held page says what the refusal of a save says', () => {
    expect(OAUTH_RESULT_TEXTS.shopIdHeld.en).toBe(shopIdHeldText(true));
    expect(OAUTH_RESULT_TEXTS.shopIdHeldSelf.en).toBe(shopIdHeldText(false));
  });
  it('a shop that cannot be told, on an instance lynox runs', () => {
    expect(OAUTH_RESULT_TEXTS.shopUnknown.en).toBe('lynox can no longer tell which shop this connection belongs to, so nothing was stored. Ask lynox support to erase the store\'s data, then connect the shop again.');
    expect(OAUTH_RESULT_TEXTS.shopUnknown.de).toBe('lynox kann nicht mehr erkennen, zu welchem Shop diese Verbindung gehört, darum wurde nichts gespeichert. Bitte den lynox-Support, die Daten des Shops zu löschen, und verbinde den Shop danach neu.');
  });
  it('a shop that cannot be told, self-hosted', () => {
    expect(OAUTH_RESULT_TEXTS.shopUnknownSelf.en).toBe('lynox can no longer tell which shop this connection belongs to, so nothing was stored. Connect the shop under a new name.');
    expect(OAUTH_RESULT_TEXTS.shopUnknownSelf.de).toBe('lynox kann nicht mehr erkennen, zu welchem Shop diese Verbindung gehört, darum wurde nichts gespeichert. Verbinde den Shop unter einem neuen Namen.');
  });
  it('self-hosted, names no lynox support on either page', () => {
    for (const t of [OAUTH_RESULT_TEXTS.shopIdHeldSelf, OAUTH_RESULT_TEXTS.shopUnknownSelf]) {
      expect(t.en).not.toMatch(SUPPORT);
      expect(t.de).not.toMatch(SUPPORT);
    }
  });
});

describe('texts with one version', () => {
  it('the German halt of a bulk run whose store connection is being erased', () => {
    expect(BULK_NOTICES.de.halted('apply', BULK_HALT_REASONS.connectionErasing)).toBe('Die Shop-Verbindung wird gerade gelöscht. Der Lauf kann nicht weitergehen.');
  });
  it('the question before erasing an id with no stored settings, English', () => {
    expect(flattenPrompt(API_SETUP_DIALOG.en.eraseHeldOnly(pv`Remove`, 'shop-acme'))).toBe('⚠ Remove: remove the store connection shop-acme? No settings are stored for it any more, but chats and runs still hold what it read from the store. Those chats and runs are erased. Remove it?');
  });
  it('the question before erasing an id with no stored settings, German', () => {
    expect(flattenPrompt(API_SETUP_DIALOG.de.eraseHeldOnly(pv`Entfernen`, 'shop-acme'))).toBe('⚠ Entfernen: die Shop-Verbindung shop-acme entfernen? Für sie sind keine Einstellungen mehr gespeichert, aber Chats und Läufe enthalten noch, was sie aus dem Shop gelesen hat. Diese Chats und Läufe werden gelöscht. Entfernen?');
  });
});
