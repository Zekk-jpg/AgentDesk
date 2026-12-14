import type { AttachmentInfo, ImageMime } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

export interface StoredAttachment extends AttachmentInfo {
  messageId: string;
  data: Uint8Array;
}

interface Row {
  id: string;
  message_id: string;
  name: string;
  mime: ImageMime;
  size: number;
  data: Uint8Array;
}

const toStored = (row: Row): StoredAttachment => ({
  id: row.id,
  messageId: row.message_id,
  name: row.name,
  mime: row.mime,
  size: row.size,
  data: row.data
});

export class AttachmentRepository {
  constructor(private readonly db: Db) {}

  /** Stores a message's images in order. */
  createAll(messageId: string, items: { name: string; mime: ImageMime; data: Uint8Array }[]): AttachmentInfo[] {
    const insert = this.db.prepare(
      'INSERT INTO attachments (id, message_id, position, name, mime, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const now = nowIso();
    return items.map((item, position) => {
      const id = newId();
      insert.run(id, messageId, position, item.name, item.mime, item.data.byteLength, item.data, now);
      return { id, name: item.name, mime: item.mime, size: item.data.byteLength };
    });
  }

  get(id: string): StoredAttachment | null {
    const row = this.db.prepare('SELECT * FROM attachments WHERE id = ?').get(id) as unknown as Row | undefined;
    return row ? toStored(row) : null;
  }

  /** The images of several messages, with their bytes. */
  forMessages(messageIds: string[]): StoredAttachment[] {
    if (messageIds.length === 0) return [];
    const rows = this.db
      .prepare(`SELECT * FROM attachments WHERE message_id IN (${messageIds.map(() => '?').join(', ')}) ORDER BY position`)
      .all(...messageIds) as unknown as Row[];
    return rows.map(toStored);
  }
}
