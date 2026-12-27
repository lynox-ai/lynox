/**
 * The plugin doors the owner lets be treated like any other write, each on one shop
 * (`plugin_door_allow`, engine.db v111).
 *
 * A write through a plugin's own door on a shop is held by that door alone
 * (`outbound-write.ts`, `pluginDoors`). A row here lifts that one reason for exactly one door
 * (a REST namespace, a `wc-ajax` action, an admin-ajax action) on exactly one shop, keyed as the
 * engine read it from the request (`pluginDoorOffer`): every other reason that holds a write still
 * holds it, and a payment provider's door is never lifted.
 *
 * Rows are only added and removed, never changed (a trigger refuses an update). They are added
 * only by the reply route, from the door the engine stored with its own question, when the owner
 * answers it in their browser session; and removed only by the owner's own route in the settings.
 * No tool reads or writes this table: the engine reads it as one snapshot per reading of a request
 * (`setPluginDoorAllowSource`).
 */
import type Database from 'better-sqlite3';
import { isPaymentDoorName, pluginDoorAllowKey, type PluginDoor, type PluginDoorAllows, type PluginDoorOnHost } from './outbound-write.js';

/** One stored door, as the settings list it. */
export interface PluginDoorAllowRow extends PluginDoorOnHost {
  readonly createdAt: string;
  readonly createdBy: string;
}

const DOORS: readonly PluginDoor[] = ['wc_ajax', 'admin_ajax', 'rest'];

/** Whether `value` is a door on a shop a row may hold: a known door, a host and a name, and no payment provider's. */
export function isStorablePluginDoor(value: PluginDoorOnHost): boolean {
  return value.host !== '' && value.name !== '' && DOORS.includes(value.door) && !isPaymentDoorName(value.name);
}

export class PluginDoorAllowStore {
  private readonly insertStmt: Database.Statement;
  private readonly deleteStmt: Database.Statement;
  private readonly listStmt: Database.Statement;
  private readonly keysStmt: Database.Statement;

  constructor(db: Database.Database) {
    this.insertStmt = db.prepare('INSERT OR IGNORE INTO plugin_door_allow (host, door, name, created_at, created_by) VALUES (?, ?, ?, ?, ?)');
    this.deleteStmt = db.prepare('DELETE FROM plugin_door_allow WHERE host = ? AND door = ? AND name = ?');
    this.listStmt = db.prepare('SELECT host, door, name, created_at, created_by FROM plugin_door_allow ORDER BY created_at, host, door, name');
    this.keysStmt = db.prepare('SELECT host, door, name FROM plugin_door_allow');
  }

  /**
   * Store `door`, by `createdBy` (a principal's tag). `true` when this added the row, `false` when
   * it was there already. Throws for a door no row may hold ({@link isStorablePluginDoor}) and when
   * the database refuses the write: then nothing is stored.
   */
  add(door: PluginDoorOnHost, createdBy: string): boolean {
    if (!isStorablePluginDoor(door)) throw new Error('not a door that can be treated like other writes');
    return this.insertStmt.run(door.host, door.door, door.name, new Date().toISOString(), createdBy).changes > 0;
  }

  /** Remove `door`. `true` when a row was removed. Throws when the database refuses the write. */
  remove(door: PluginDoorOnHost): boolean {
    return this.deleteStmt.run(door.host, door.door, door.name).changes > 0;
  }

  list(): PluginDoorAllowRow[] {
    return (this.listStmt.all() as { host: string; door: PluginDoor; name: string; created_at: string; created_by: string }[])
      .map((r) => ({ host: r.host, door: r.door, name: r.name, createdAt: r.created_at, createdBy: r.created_by }));
  }

  /** The stored doors as the reading of a request takes them: read from the table on each call. */
  snapshot(): PluginDoorAllows {
    return new Set((this.keysStmt.all() as { host: string; door: PluginDoor; name: string }[]).map((r) => pluginDoorAllowKey(r.host, r.door, r.name)));
  }
}
