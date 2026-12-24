import {
  type AlertKind,
  type AlertState,
  nextOverSince,
  OPTIONAL_KINDS,
  type OptionalKind,
  type QuietHours,
} from "./alerts";
import type { Device, Reading } from "./switchbot";

/*
 * 測った値の置き場 (docs/design.md の「値をためる」)。
 * samples は 1 分に 1 件まで。hourly は 1 時間ごとのまとめで、値が届くたびに足す (あとでまとめて計算しない)。
 */

export const RECORD_TABLES = `
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  cloud INTEGER NOT NULL,
  webhook_count INTEGER NOT NULL DEFAULT 0,
  webhook_at INTEGER,
  webhook_body TEXT
) WITHOUT ROWID;
CREATE TABLE samples (
  device_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  temperature REAL,
  humidity REAL,
  co2 INTEGER,
  source TEXT NOT NULL,
  PRIMARY KEY (device_id, at)
) WITHOUT ROWID;
CREATE TABLE hourly (
  device_id TEXT NOT NULL,
  metric TEXT NOT NULL,
  hour INTEGER NOT NULL,
  min REAL NOT NULL,
  max REAL NOT NULL,
  sum REAL NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (device_id, metric, hour)
) WITHOUT ROWID;
`;

/**
 * 部屋。記録には、そのときの部屋の番号を残す (部屋がないとき、分からないときは空)。
 * まとめは、部屋ごとに分けるために主キーを変えるので、作り直して写す
 */
export const ROOM_TABLES = `
CREATE TABLE rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL) WITHOUT ROWID;
ALTER TABLE devices ADD COLUMN room_id TEXT NOT NULL DEFAULT '';
ALTER TABLE samples ADD COLUMN room_id TEXT NOT NULL DEFAULT '';
CREATE TABLE hourly_by_room (
  device_id TEXT NOT NULL,
  metric TEXT NOT NULL,
  hour INTEGER NOT NULL,
  room_id TEXT NOT NULL,
  min REAL NOT NULL,
  max REAL NOT NULL,
  sum REAL NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (device_id, metric, hour, room_id)
) WITHOUT ROWID;
INSERT INTO hourly_by_room (device_id, metric, hour, room_id, min, max, sum, count)
  SELECT device_id, metric, hour, '', min, max, sum, count FROM hourly;
DROP TABLE hourly;
ALTER TABLE hourly_by_room RENAME TO hourly;
`;

/**
 * 部屋ごとの CO2 の目安 (NULL なら全体の目安に従う)。
 * あわせて、部屋を残し始める前の記録を、今の部屋のものにする (移していたかは分からないので、1 度だけ)
 */
export const CO2_LIMIT_AND_ROOM_BACKFILL = `
ALTER TABLE rooms ADD COLUMN co2_limit INTEGER;
UPDATE samples SET room_id = (SELECT room_id FROM devices WHERE id = device_id)
  WHERE room_id = '' AND device_id IN (SELECT id FROM devices WHERE room_id <> '');
INSERT INTO hourly (device_id, metric, hour, room_id, min, max, sum, count)
  SELECT device_id, metric, hour, devices.room_id, min, max, sum, count
  FROM hourly JOIN devices ON devices.id = device_id
  WHERE hourly.room_id = '' AND devices.room_id <> ''
  ON CONFLICT (device_id, metric, hour, room_id) DO UPDATE SET
    min = min(min, excluded.min), max = max(max, excluded.max),
    sum = sum + excluded.sum, count = count + excluded.count;
DELETE FROM hourly
  WHERE room_id = '' AND device_id IN (SELECT id FROM devices WHERE room_id <> '');
`;

/** 知らせ。CO2 が目安を超え始めた時刻と、部屋ごとに知らせるかどうか (co2_notified_since は、もう使わない) */
export const ALERT_COLUMNS = `
ALTER TABLE devices ADD COLUMN co2_over_since INTEGER;
ALTER TABLE devices ADD COLUMN co2_notified_since INTEGER;
ALTER TABLE rooms ADD COLUMN notify INTEGER NOT NULL DEFAULT 1;
`;

/** 部屋ごとの、知らせの段階。key は部屋の番号で、部屋を決めていなければ機器の番号 */
export const ROOM_ALERTS_TABLE = `
CREATE TABLE room_alerts (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  said TEXT NOT NULL,
  sent INTEGER NOT NULL
) WITHOUT ROWID;
`;

/** 目安を下回り、窓を閉めてよくなるのを待ち始めた時刻 */
export const ALERT_BELOW_COLUMN = "ALTER TABLE room_alerts ADD COLUMN below_since INTEGER";

const DEFAULT_QUIET_HOURS: QuietHours = { from: "22:00", to: "07:00" };

/** 決めていないときの CO2 の目安 (ppm) と、決められる範囲 */
export const DEFAULT_CO2_LIMIT = 1000;
export const CO2_LIMIT_RANGE = { min: 500, max: 5000 } as const;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const SAMPLE_RETENTION_MS = 90 * 24 * HOUR_MS;
/** 間隔の区切りを、日本時間の 0 時に合わせる */
const JST_OFFSET_MS = 9 * HOUR_MS;
/** 記録が途切れたとき、最後の値が続いていたとみなす長さ */
const MAX_HOLD_MS = 15 * MINUTE_MS;

/** 測れる範囲。外れた値は残さない (Webhook には署名がないので、届いた値を信じきらない) */
const RANGES = { temperature: [-40, 80], humidity: [0, 100], co2: [1, 9999] } as const;
export type Metric = keyof typeof RANGES;
export const METRICS = Object.keys(RANGES) as Metric[];

export type Source = "webhook" | "poll";

export type StoredDevice = {
  id: string;
  name: string;
  room: string | null;
  room_id: string;
  /** 部屋で決めた CO2 の目安。なければ null */
  co2_limit: number | null;
  /** 部屋で知らせるか (0 なら知らせない)。部屋がなければ null で、知らせる */
  notify: number | null;
  /** CO2 が目安を超え始めた時刻。超えていなければ null */
  co2_over_since: number | null;
  type: string;
  cloud: number;
  webhook_count: number;
  webhook_at: number | null;
  webhook_body: string | null;
};

export type SampleRow = {
  at: number;
  temperature: number | null;
  humidity: number | null;
  co2: number | null;
  source: Source;
  room_id: string;
};

/** summary は期間の全体、buckets は間隔ごとの平均 (記録のない間隔は入らない) */
export type History = {
  summary: Partial<Record<Metric, { min: number; average: number; max: number }>>;
  buckets: { start: number; averages: Partial<Record<Metric, number>> }[];
};

/** since からの部屋。部屋がないとき、分からないときは null */
export type Stay = { since: number; room: string | null };

/** roomIds を渡せば、その部屋にあったときの記録だけ */
type Range = { from: number; to: number; roomIds?: string[] | undefined };

type BucketRow = { bucket: number; metric: Metric; min: number; max: number; average: number };

/** Webhook の deviceMac と API の deviceId を同じ形にする */
function normalizeId(id: string): string {
  return id.replace(/[:-]/g, "").toUpperCase();
}

export class Records {
  readonly #sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
  }

  setting(key: string): string | undefined {
    return this.#sql
      .exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)
      .toArray()[0]?.value;
  }

  setSetting(key: string, value: string) {
    this.#sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", key, value);
  }

  /** 機器の一覧に合わせる。一覧から消えた機器は、cloud を 0 にして外す (記録は残し、戻れば続きから使う) */
  saveDevices(devices: Device[]) {
    for (const { id, name, room, roomId, type, cloud } of devices) {
      if (room !== null) {
        this.#sql.exec(
          `INSERT INTO rooms (id, name) VALUES (?, ?)
           ON CONFLICT (id) DO UPDATE SET name = excluded.name WHERE name <> excluded.name`,
          roomId,
          room,
        );
      }
      this.#sql.exec(
        `INSERT INTO devices (id, name, room_id, type, cloud) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, room_id = excluded.room_id,
           type = excluded.type, cloud = excluded.cloud,
           co2_over_since = CASE WHEN room_id = excluded.room_id THEN co2_over_since END
         WHERE (name, room_id, type, cloud) IS NOT
           (excluded.name, excluded.room_id, excluded.type, excluded.cloud)`,
        id,
        name,
        roomId,
        type,
        cloud ? 1 : 0,
      );
    }
    this.#sql.exec(
      "UPDATE devices SET cloud = 0 WHERE cloud = 1 AND id NOT IN (SELECT value FROM json_each(?))",
      JSON.stringify(devices.map(({ id }) => id)),
    );
  }

  devices(): StoredDevice[] {
    return this.#sql
      .exec<StoredDevice>(
        "SELECT devices.*, rooms.name AS room, co2_limit, notify FROM devices LEFT JOIN rooms ON rooms.id = room_id",
      )
      .toArray();
  }

  /** 全体の CO2 の目安 */
  co2Limit(): number {
    return Number(this.setting("co2_limit") ?? DEFAULT_CO2_LIMIT);
  }

  setCo2Limits(all: number, rooms: Map<string, { limit: number | null; notify: boolean }>) {
    this.setSetting("co2_limit", String(all));
    for (const [id, { limit, notify }] of rooms) {
      this.#sql.exec(
        "UPDATE rooms SET co2_limit = ?, notify = ? WHERE id = ?",
        limit,
        notify ? 1 : 0,
        id,
      );
    }
    // 超えているかどうかを、新しい目安で見直す
    for (const { id, room_id, co2_limit, co2_over_since: since } of this.devices()) {
      const latest = this.latest(id);
      if (latest === undefined || latest.co2 === null) continue;
      const over = latest.co2 > (co2_limit ?? all);
      this.#setOverSince(id, over ? (since ?? latest.at) : null);
      // 目安を変えただけで「下がった」とは知らせないよう、待っているものも忘れる
      if (!over) this.deleteAlertState(room_id || id);
    }
  }

  #setOverSince(deviceId: string, since: number | null) {
    this.#sql.exec("UPDATE devices SET co2_over_since = ? WHERE id = ?", since, deviceId);
  }

  alertState(key: string): AlertState | undefined {
    const row = this.#sql
      .exec<{
        kind: AlertKind;
        at: number;
        said: string;
        sent: number;
        below_since: number | null;
      }>("SELECT kind, at, said, sent, below_since FROM room_alerts WHERE key = ?", key)
      .toArray()[0];
    if (row === undefined) return undefined;
    const { kind, at, said, sent, below_since: belowSince } = row;
    return { kind, at, said: JSON.parse(said) as AlertKind[], sent: sent === 1, belowSince };
  }

  saveAlertState(key: string, { kind, at, said, sent, belowSince }: AlertState) {
    this.#sql.exec(
      "INSERT OR REPLACE INTO room_alerts (key, kind, at, said, sent, below_since) VALUES (?, ?, ?, ?, ?, ?)",
      key,
      kind,
      at,
      JSON.stringify(said),
      sent ? 1 : 0,
      belowSince,
    );
  }

  /** 段階が kind のままなら、送り終えたもの (sent が false なら、まだのもの) にする */
  markSent(key: string, kind: AlertKind, sent: boolean) {
    this.#sql.exec(
      "UPDATE room_alerts SET sent = ? WHERE key = ? AND kind = ?",
      sent ? 1 : 0,
      key,
      kind,
    );
  }

  deleteAlertState(key: string) {
    this.#sql.exec("DELETE FROM room_alerts WHERE key = ?", key);
  }

  /** keys にない部屋の段階を忘れる */
  keepAlertStates(keys: string[]) {
    this.#sql.exec(
      "DELETE FROM room_alerts WHERE key NOT IN (SELECT value FROM json_each(?))",
      JSON.stringify(keys),
    );
  }

  /** 窓を閉めてよい CO2 の値。決めていなければ undefined */
  closeLevel(): number | undefined {
    const stored = this.setting("close_co2");
    return stored === undefined ? undefined : Number(stored);
  }

  setCloseLevel(ppm: number | null) {
    if (ppm === null) this.deleteSetting("close_co2");
    else this.setSetting("close_co2", String(ppm));
  }

  /** 最初の知らせのほかに、使う段階。決めていなければ、すべて */
  alertKinds(): readonly OptionalKind[] {
    const stored = this.setting("alert_kinds");
    return stored === undefined ? OPTIONAL_KINDS : (JSON.parse(stored) as OptionalKind[]);
  }

  setAlertKinds(kinds: OptionalKind[]) {
    this.setSetting("alert_kinds", JSON.stringify(kinds));
  }

  deleteSetting(key: string) {
    this.#sql.exec("DELETE FROM settings WHERE key = ?", key);
  }

  quietHours(): QuietHours {
    const stored = this.setting("quiet_hours");
    return stored === undefined ? DEFAULT_QUIET_HOURS : (JSON.parse(stored) as QuietHours);
  }

  setQuietHours(quiet: QuietHours) {
    this.setSetting("quiet_hours", JSON.stringify(quiet));
  }

  /** その名前の部屋の番号 (消して作り直した部屋は、同じ名前で番号が違う) */
  roomIds(name: string): string[] {
    return this.#sql
      .exec<{ id: string }>("SELECT id FROM rooms WHERE name = ?", name)
      .toArray()
      .map(({ id }) => id);
  }

  findDevice(mac: string): StoredDevice | undefined {
    const id = normalizeId(mac);
    return this.devices().find((device) => normalizeId(device.id) === id);
  }

  noteWebhook(deviceId: string, body: string, now: number) {
    this.#sql.exec(
      "UPDATE devices SET webhook_count = webhook_count + 1, webhook_at = ?, webhook_body = ? WHERE id = ?",
      now,
      body,
      deviceId,
    );
  }

  /** 値を、そのときの部屋と一緒に残す。同じ 1 分に 2 件目が来たら捨てる。残したら true */
  addSample(deviceId: string, reading: Reading, now: number, source: Source): boolean {
    const value = (metric: Metric) => {
      const [min, max] = RANGES[metric];
      const v = reading[metric];
      return v !== undefined && v >= min && v <= max ? v : null;
    };
    const values = METRICS.map((metric) => [metric, value(metric)] as const);
    if (values.every(([, v]) => v === null)) return false;

    const device = this.#sql
      .exec<Pick<StoredDevice, "room_id" | "co2_limit" | "co2_over_since">>(
        "SELECT room_id, co2_limit, co2_over_since FROM devices LEFT JOIN rooms ON rooms.id = room_id WHERE devices.id = ?",
        deviceId,
      )
      .toArray()[0];
    const roomId = device?.room_id ?? "";
    const at = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    const inserted = this.#sql
      .exec(
        `INSERT OR IGNORE INTO samples (device_id, at, temperature, humidity, co2, source, room_id)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING at`,
        deviceId,
        at,
        value("temperature"),
        value("humidity"),
        value("co2"),
        source,
        roomId,
      )
      .toArray();
    if (inserted.length === 0) return false;

    const co2 = value("co2");
    if (device !== undefined && co2 !== null) {
      const limit = device.co2_limit ?? this.co2Limit();
      const since = nextOverSince(device.co2_over_since, { at, co2, limit });
      if (since !== device.co2_over_since) this.#setOverSince(deviceId, since);
    }

    const hour = Math.floor(now / HOUR_MS) * HOUR_MS;
    for (const [metric, v] of values) {
      if (v === null) continue;
      this.#sql.exec(
        `INSERT INTO hourly (device_id, metric, hour, room_id, min, max, sum, count)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT (device_id, metric, hour, room_id) DO UPDATE SET
           min = min(min, excluded.min), max = max(max, excluded.max),
           sum = sum + excluded.sum, count = count + 1`,
        deviceId,
        metric,
        hour,
        roomId,
        v,
        v,
        v,
      );
    }
    return true;
  }

  /** since からの CO2 で、いちばん低い値 */
  lowestCo2(deviceId: string, since: number): number | null {
    return this.#sql
      .exec<{ co2: number | null }>(
        "SELECT min(co2) AS co2 FROM samples WHERE device_id = ? AND at >= ?",
        deviceId,
        since,
      )
      .one().co2;
  }

  /** 最後の記録。until を渡せば、それまでで最後のもの */
  latest(deviceId: string, until = Number.MAX_SAFE_INTEGER): SampleRow | undefined {
    return this.#sql
      .exec<SampleRow>(
        "SELECT at, temperature, humidity, co2, source, room_id FROM samples WHERE device_id = ? AND at <= ? ORDER BY at DESC LIMIT 1",
        deviceId,
        until,
      )
      .toArray()[0];
  }

  /** 期間の集計。raw なら 1 件ごとの値から、でなければ 1 時間ごとのまとめから */
  history(
    deviceId: string,
    { from, to, bucketMs, raw, roomIds }: Range & { bucketMs: number; raw: boolean },
  ): History {
    const bucketOf = (column: string) =>
      `(${column} + ${JST_OFFSET_MS}) / CAST(${Math.trunc(bucketMs)} AS INTEGER)`;
    const inRoom = roomIds === undefined ? "" : "AND room_id IN (SELECT value FROM json_each(?4))";
    const query = raw
      ? METRICS.map(
          (metric) => `SELECT ${bucketOf("at")} AS bucket, '${metric}' AS metric,
              min(${metric}) AS min, max(${metric}) AS max, avg(${metric}) AS average
            FROM samples WHERE device_id = ?1 AND at >= ?2 AND at < ?3 AND ${metric} IS NOT NULL ${inRoom}
            GROUP BY 1`,
        ).join(" UNION ALL ")
      : `SELECT ${bucketOf("hour")} AS bucket, metric,
            min(min) AS min, max(max) AS max, sum(sum) / sum(count) AS average
          FROM hourly WHERE device_id = ?1 AND metric IN ('temperature', 'humidity', 'co2')
            AND hour >= ?2 AND hour < ?3 ${inRoom} GROUP BY 1, 2`;
    const start = raw ? from : Math.floor(from / HOUR_MS) * HOUR_MS;
    const rows = this.#sql
      .exec<BucketRow>(
        `${query} ORDER BY 1`,
        deviceId,
        start,
        to,
        ...(roomIds === undefined ? [] : [JSON.stringify(roomIds)]),
      )
      .toArray();

    const buckets = new Map<number, Partial<Record<Metric, number>>>();
    const summary: History["summary"] = {};
    for (const metric of METRICS) {
      const own = rows.filter((row) => row.metric === metric);
      if (own.length === 0) continue;
      for (const { bucket, average } of own) {
        buckets.set(bucket, { ...buckets.get(bucket), [metric]: average });
      }
      summary[metric] = {
        min: Math.min(...own.map((row) => row.min)),
        max: Math.max(...own.map((row) => row.max)),
        // 値は変わったときに多く届くので、件数ではなく間隔ごとにならす
        average: own.reduce((sum, row) => sum + row.average, 0) / own.length,
      };
    }
    return {
      summary,
      buckets: [...buckets]
        .sort(([a], [b]) => a - b)
        .map(([bucket, averages]) => ({ start: bucket * bucketMs - JST_OFFSET_MS, averages })),
    };
  }

  /** CO2 が ppm を超えていた時間 (分)。次の記録までその値が続いたとみなす (途切れたら 15 分まで) */
  minutesAbove(deviceId: string, { from, to, ppm, roomIds }: Range & { ppm: number }): number {
    const { ms } = this.#sql
      .exec<{ ms: number | null }>(
        `SELECT sum(min(coalesce(next, ?3) - at, ${MAX_HOLD_MS})) AS ms FROM (
           SELECT at, co2, room_id, lead(at) OVER (ORDER BY at) AS next FROM samples
           WHERE device_id = ?1 AND at >= ?2 AND at < ?3 AND co2 IS NOT NULL
         ) WHERE co2 > ?4 ${roomIds === undefined ? "" : "AND room_id IN (SELECT value FROM json_each(?5))"}`,
        deviceId,
        from,
        to,
        ppm,
        ...(roomIds === undefined ? [] : [JSON.stringify(roomIds)]),
      )
      .one();
    return Math.round((ms ?? 0) / MINUTE_MS);
  }

  /** 期間のあいだに、どの部屋にあったか。古い順で、部屋が変わったところだけ */
  stays(deviceId: string, { from, to, raw }: Range & { raw: boolean }): Stay[] {
    const rows = this.#sql
      .exec<{ at: number; room_id: string; room: string | null }>(
        raw
          ? `SELECT at, room_id, name AS room FROM (
               SELECT at, room_id, lag(room_id) OVER (ORDER BY at) AS previous FROM samples
               WHERE device_id = ? AND at >= ? AND at < ?
             ) LEFT JOIN rooms ON rooms.id = room_id
             WHERE previous IS NULL OR previous <> room_id ORDER BY at`
          : `SELECT DISTINCT hour AS at, room_id, name AS room
             FROM hourly LEFT JOIN rooms ON rooms.id = room_id
             WHERE device_id = ? AND metric IN ('temperature', 'humidity', 'co2')
               AND hour >= ? AND hour < ? ORDER BY hour`,
        deviceId,
        raw ? from : Math.floor(from / HOUR_MS) * HOUR_MS,
        to,
      )
      .toArray();
    const stays: Stay[] = [];
    let last: string | undefined;
    // まとめでは、移した 1 時間に前と後の部屋が並ぶ。前の部屋の続きを先に見る
    for (const hour of Map.groupBy(rows, (row) => row.at).values()) {
      hour.sort((a, b) => Number(b.room_id === last) - Number(a.room_id === last));
      for (const { at, room_id, room } of hour) {
        if (room_id !== last) stays.push({ since: at, room });
        last = room_id;
      }
    }
    return stays;
  }

  /** 古い値を消す。機器ごとに主キーの範囲で引く (at だけで引くと、全部の行を読む) */
  prune(now: number) {
    for (const { id } of this.devices()) {
      this.#sql.exec(
        "DELETE FROM samples WHERE device_id = ? AND at < ?",
        id,
        now - SAMPLE_RETENTION_MS,
      );
    }
  }
}
