import { describe, it, expect, afterEach } from 'vitest';
import { t, setLocale, getLocale } from './i18n.svelte.js';

/**
 * Verbatim: the API connections page and the texts that point at it say "connection", not
 * "profile", and the first connect has its own sentence and button. The strings are written out
 * here, not read from the table, so a change of wording fails this test until the review has seen it.
 */
const WORDING: Array<[string, string, string]> = [
	["settings.apis", "API-Verbindungen", "API connections"],
	["apis.title", "API-Verbindungen", "API connections"],
	["apis.no_profiles", "Noch keine API-Verbindung eingerichtet.", "No API connection set up yet."],
	["apis.import_undetermined", "lynox konnte beim Start nicht prüfen, ob im Ordner der API-Verbindungen noch Dateien zu übernehmen sind. Bis zu einem Start, bei dem das gelingt, funktionieren Verbindungen mit Zugangsdaten nicht und fehlen in dieser Liste, und neue lassen sich nicht speichern. lynox hat nichts gelöscht.", "At its start, lynox could not check whether the API connections folder still holds files to take over. Until a start at which it can, connections with credentials do not work and are missing from this list, and new ones cannot be saved. lynox deleted nothing."],
	["apis.delete_undetermined", "Nicht gelöscht: lynox konnte beim Start nicht prüfen, ob eine andere Verbindung dasselbe Token nutzt.", "Not deleted: at its start, lynox could not check whether another connection uses the same token."],
	["apis.import_undetermined_self", "Starte lynox neu, aber erst, wenn keine Wiederherstellung mehr läuft. Bleibt der Hinweis, prüf, ob lynox den Ordner lesen darf. Den Grund nennt das Log, das lynox beim Start schreibt.", "Restart lynox, but only once no restore is running. If this notice stays, check that lynox is allowed to read the folder. The log lynox writes at its start names the cause."],
	["apis.import_undetermined_managed", "Läuft gerade eine Wiederherstellung, warte, bis sie fertig ist, und lade dann die Seite neu. Steht der Hinweis noch da oder läuft keine, schreib an support@lynox.ai.", "If a restore is running, wait until it is done, then reload the page. If this notice is still here, or no restore is running, write to support@lynox.ai."],
	["apis.import_undetermined_failed", "Lade die Seite neu, dann steht hier, was du tun kannst.", "Reload the page to see what you can do."],
	["apis.import_waiting", "Die API-Verbindungen von vor der Umstellung auf engine.db sind noch nicht übernommen: Der Import wartet auf die folgenden Dateien im Ordner der API-Verbindungen. Bis jede repariert oder gelöscht ist, fehlen alle diese Verbindungen. Repariere die Datei oder lösche sie; übernommen wird beim nächsten Start.", "The API connections saved before the move to engine.db are not imported yet: the import waits on the files below in the API connections directory. Until each is repaired or deleted, none of those connections are available. Repair the file or delete it; the import runs at the next start."],
	["apis.flat_discard_confirm", "Alle {count} Einträge im Ordner der API-Verbindungen verwerfen? lynox entfernt sie ungelesen, auch Ordner samt Inhalt. Das lässt sich nicht rückgängig machen.", "Discard all {count} entries in the API connections folder? lynox removes them unread, including folders and everything in them. This cannot be undone."],
	["apis.flat_discard_confirm_open", "Der Import der älteren Verbindungen wartet noch: Damit verwirfst du auch gültige Verbindungsdateien, die noch nicht übernommen sind.", "The import of the earlier connections is still pending: this also discards valid connection files that are not imported yet."],
	["apis.flat_reason_unknown_id", "nennt eine Verbindung, die in lynox nicht gespeichert ist", "names a connection that is not stored in lynox"],
	["apis.flat_reason_no_store", "wird behalten, weil lynox bei diesem Start keine gespeicherten Verbindungen hat", "is kept because lynox has no stored connections on this start"],
	["apis.flat_left_restore_lock", "Eine Wiederherstellung oder ein Migrations-Import kann das Datenverzeichnis sperren. Solange es gesperrt ist, entfernt lynox im Ordner der API-Verbindungen von selbst nichts. Läuft keiner, stammt die Datei .restore-lock im Datenverzeichnis von einem, der abgebrochen ist.", "A restore or a migration import may hold the data directory. While it is held, lynox removes nothing in the API connections folder on its own. If none is running, the file .restore-lock in the data directory is left from one that stopped."],
	["apis.flat_left_missing_hint", "Eine Verbindung, die in lynox fehlt und die du brauchst, legst du neu an, bevor du verwirfst.", "Set up a connection that is missing from lynox and that you need before you discard."],
	["apis.import_waiting_not_a_profile", "ist keine lesbare API-Verbindung (nötig sind id und base_url als Text, name als Text oder Zahl und description)", "is no API connection that can be read (it needs an id and a base_url that are text, a name that is text or a number, and a description)"],
	["apis.endpoints", "Endpunkte", "Endpoints"],
	["apis.delete_confirm", "API-Verbindung „{name}“ wirklich löschen?", "Really delete the API connection “{name}”?"],
	["apis.delete_left_slot_partner", "Im Vault geblieben: {names}. Eine andere Verbindung, deren ID sich nur durch - statt _ unterscheidet, nutzt denselben Platz und denselben Token.", "Left in the vault: {names}. Another connection whose id differs only in - versus _ uses the same slot and the same token."],
	["apis.delete_left_unreadable", "Im Vault geblieben: {names}. Eine gespeicherte Verbindung, die nicht gelesen werden konnte, nennt sie auch, deshalb wurden sie nicht entfernt. Kein späteres Löschen nimmt sie mit: Entferne sie von Hand, sobald klar ist, dass sie nicht zu jener Verbindung gehören.", "Left in the vault: {names}. A stored connection that could not be read names them too, so they were not removed. No later delete takes them: remove them by hand once it is clear they are not that connection's."],
	["apis.create_in_chat", "Neue Verbindung", "New connection"],
	["apis.create_in_chat_prompt", "Ich möchte eine neue API-Verbindung einrichten.", "I'd like to set up a new API connection."],
	["apis.manage_in_chat_prompt", "Ich möchte diese API-Verbindung verwalten:", "I'd like to manage this API connection:"],
	["apis.reconnect_not_yours", "Neu verbinden kannst du diese Verbindung nicht, weil du sie nicht eingerichtet hast. Brauchst du sie, wende dich an den Inhaber.", "You cannot reconnect this connection because you did not set it up. If you need it, ask the owner."],
	["apis.owner_only_notice", "Verbindungen löschen und den App-Zugang eintragen kann nur der Inhaber dieser Instanz. Brauchst du das, wende dich an den Inhaber.", "Only the owner of this instance can delete connections or enter app credentials. If you need that, ask the owner."],
	["integrations.preset_client_other_names", "Diese Verbindung nutzt einen App-Zugang, den lynox früher anders gespeichert hat. Was du hier einträgst, käme bei ihr nicht an. Bitte lynox im Chat, die Verbindung zu aktualisieren. Danach zeigt sie hier den App-Zugang dieser Instanz. Ist das Formular leer, trägst du Client-ID und Client-Secret noch einmal ein.", "This connection uses app credentials that lynox stored differently in the past. What you enter here would not reach it. Ask lynox in the chat to update the connection. It then shows the app credentials of this instance here. If the form is empty, enter the Client ID and Client Secret once more."],
	["takeover.connection", "{name} hat {provider} mit einem eigenen Konto verbunden{account}. Nach dem Übernehmen nutzt der Plan diese Verbindung nicht mehr. Braucht er sie, verbinde das Programm selbst mit deinem Konto: in den Einstellungen unter „API-Verbindungen“ über „Neue Verbindung“. Sonst kann der Plan diesen Schritt nicht ausführen.", "{name} connected {provider} with an account of their own{account}. After you take over, the plan no longer uses this connection. If it needs it, connect the service yourself with your own account: in Settings under “API connections”, via “New connection”. Otherwise the plan cannot run this step."],
	["integrations.preset_client_saved", "Gespeichert. Verbinde jetzt dein Konto mit dem Knopf unten.", "Saved. Connect your account with the button below."],
	["integrations.preset_client_saved_plain", "Gespeichert.", "Saved."],
	["apis.connect_first_intro", "Der App-Zugang ist gespeichert. Verbinde jetzt dein {provider}-Konto, damit lynox es nutzen kann.", "The app credentials are saved. Connect your {provider} account so lynox can use it."],
	["apis.connect_first", "Konto verbinden", "Connect account"],
	["apis.connect_first_not_yours", "Verbinden kann diese Verbindung nur, wer sie eingerichtet hat. Brauchst du sie, wende dich an den Inhaber.", "Only the person who set up this connection can connect it. If you need it, ask the owner."],
	["bulk.halt.credential_before", "Öffne Einstellungen → API-Verbindungen und tippe bei der Verbindung für {provider} auf „Im Chat verwalten“, um den Zugang neu zu verbinden. Gibt es dort keine, bitte lynox im Chat, den Zugang einzurichten.", "Open Settings → API connections and tap “Manage in chat” on the connection for {provider} to reconnect the access. If there is no connection, ask lynox in the chat to set up the access."],
	["bulk.halt.unauthorized_before", "Öffne Einstellungen → API-Verbindungen und tippe bei der Verbindung für {provider} auf „Im Chat verwalten“, um den Zugang neu zu verbinden. Danach kannst du fortsetzen.", "Open Settings → API connections and tap “Manage in chat” on the connection for {provider} to reconnect the access. Then you can continue."],
	["secrets.preset_client_use_form", "Das ist das Client-Secret einer eingebauten Verbindung. Du trägst es im App-Zugang der Verbindung ein (Einstellungen → API-Verbindungen), nicht hier.", "This is the client secret of a built-in provider. Enter it under “App credentials” in its connection (Settings → API connections), not here."],
	["bulk.halt.unauthorized_before_check", "Öffne Einstellungen → API-Verbindungen und tippe bei der Verbindung für {provider} auf „Im Chat verwalten“, um den Zugang neu zu verbinden. Danach kannst du nachprüfen.", "Open Settings → API connections and tap “Manage in chat” on the connection for {provider} to reconnect the access. Then you can check again."],
	["apis.delete_confirm_unnamed", "Diese API-Verbindung wirklich löschen?", "Really delete this API connection?"],
	["apis.delete_confirm_host", "Die API-Verbindung für {host} wirklich löschen?", "Really delete the API connection for {host}?"],
	["secrets.retired_preset_client", "Dieser Name gehört zu einer eingebauten Verbindung, die lynox nicht mehr anbietet, und lässt sich hier nicht speichern. Wähl für eine eigene Verbindung einen anderen Namen.", "This name belongs to a built-in provider lynox no longer offers, so it can't be saved here. For a connection of your own, choose another name."],
	["workflow_library.takeover.connection", "{name} hat {provider} mit einem eigenen Konto verbunden{account}. Nach dem Übernehmen nutzt der Workflow diese Verbindung nicht mehr. Braucht er sie, verbinde das Programm selbst mit deinem Konto: in den Einstellungen unter „API-Verbindungen“ über „Neue Verbindung“. Sonst scheitern die markierten Schritte.", "{name} connected {provider} with an account of their own{account}. After you take over, the workflow no longer uses this connection. If it needs it, connect the service yourself with your own account: in Settings under “API connections”, via “New connection”. Otherwise the marked steps fail."],
	["bulk.halt.storeClientMisnamed", "In der Verbindung für {provider} stehen die Zugangsdaten der App unter anderen Namen, als lynox zum Erneuern erwartet.", "In the connection for {provider}, the app credentials are stored under other names than lynox expects for renewing."],
	["bulk.halt.storeClientMisnamed_before", "Bitte lynox im Chat, die Verbindung für {provider} anzupassen. Danach kannst du den Lauf hier fortsetzen.", "Ask lynox in the chat to fix the connection for {provider}. Then you can continue the run here."],
	["bulk.halt.storeClientMisnamed_before_check", "Bitte lynox im Chat, die Verbindung für {provider} anzupassen. Danach kannst du nachprüfen.", "Ask lynox in the chat to fix the connection for {provider}. Then you can check again."],
];

/**
 * Left out on purpose: the five erasure notices on the same page still say "profile". They are
 * binding text and change only after their own sign-off; their wording is held verbatim in
 * `components/apistoreview-provider-revocation.svelte.test.ts`.
 */
const NOT_YET = ['apis.erasure_notice', 'apis.erasure_notice_avert', 'apis.erasure_reconnected_notice', 'apis.erasure_reconnected_avert', 'apis.erasure_connected_again_notice'];

const before = getLocale();
afterEach(() => { setLocale(before); });

describe('the API connections wording', () => {
	it.each(WORDING)('%s, German', (key, de) => {
		setLocale('de');
		expect(t(key)).toBe(de);
	});
	it.each(WORDING)('%s, English', (key, _de, en) => {
		setLocale('en');
		expect(t(key)).toBe(en);
	});
	it('leaves the erasure notices out of this change', () => {
		expect(WORDING.map(([k]) => k).filter((k) => NOT_YET.includes(k))).toEqual([]);
	});
});
