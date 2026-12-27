// Terrarium Bistro booking engine.
// Framework-free on purpose: it takes a D1-style database so the same code runs
// on Cloudflare (D1) and in local tests (SQLite).

export type Row = Record<string, unknown>;
export interface Stmt {
  bind(...values: unknown[]): Stmt;
  first<T = Row>(): Promise<T | null>;
  all<T = Row>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes?: number; last_row_id?: number } }>;
}
export interface DB {
  prepare(sql: string): Stmt;
}

export type Service = { name: string; times: string[] };
/** A table on the floor. Tables that share a join group can be pushed together for bigger parties. */
export type Table = { name: string; seats: number; area: string; join: string };
export type Settings = {
  online: boolean; // accept online bookings at all
  slotCovers: number; // most guests who can start in one time slot
  capacity: number; // seats in the restaurant
  duration: number; // minutes a table is held
  maxOnline: number; // largest party bookable online
  daysAhead: number; // how far ahead guests can book
  minNotice: number; // minutes of notice needed for a same-day booking
  closedWeekdays: number[]; // 0 = Sunday ... 6 = Saturday
  services: Service[];
  reminders: boolean; // email guests a reminder the day before
  tables: Table[]; // the floor plan, used for automatic table assignment and the table view
  depositFrom: number; // parties of this size or more pay a deposit (0 = no deposits)
  depositPerHead: number; // deposit per guest, in pounds
  depositHours: number; // cancel at least this many hours before to have the deposit refunded
  timeLimits: Record<string, number>; // standard online limit for particular times, every day (e.g. 19:00: 8); other times use slotCovers
  lastOnline: Record<string, string>; // latest time bookable online, by weekday ("0" = Sunday); later times ask guests to call
  firstOnline: Record<string, string>; // earliest time bookable that weekday (e.g. no breakfast); earlier times are not offered
};

const range = (fromH: number, toH: number) => {
  const out: string[] = [];
  for (let m = fromH * 60; m <= toH * 60; m += 30) out.push(fromMins(m));
  return out;
};

export const DEFAULTS: Settings = {
  online: true,
  slotCovers: 12,
  capacity: 40,
  duration: 120,
  maxOnline: 8,
  daysAhead: 120,
  minNotice: 60,
  closedWeekdays: [2],
  reminders: true,
  depositFrom: 9,
  depositPerHead: 10,
  depositHours: 48,
  // Chosen by the owner on 26 Dec 2026 from the covers maths: keeping 18:30, 19:00 and 19:30 to 8 guests each leaves most
  // tables free to be sold twice (around 18:00 and 20:00), about 7 more guests on a busy night and nothing lost on quiet ones.
  timeLimits: { "18:30": 8, "19:00": 8, "19:30": 8 },
  // Owner, 27 Dec 2026: on Sundays and Mondays the last online booking is 20:00; 20:30 and 21:00 still show and ask guests to call.
  lastOnline: { "0": "20:00", "1": "20:00" },
  // Owner, 27 Dec 2026: from 1 Jan 2027 no breakfast on Mondays, Wednesdays and Thursdays; the first booking is 12:00.
  firstOnline: { "1": "12:00", "3": "12:00", "4": "12:00" },
  // A starting layout for 40 seats: replace it with the real tables in Settings.
  tables: [
    ...[1, 2, 3, 4].map((n) => ({ name: String(n), seats: 2, area: "Window", join: "A" })),
    ...[5, 6, 7, 8, 9, 10, 11, 12].map((n) => ({ name: String(n), seats: 4, area: "Restaurant", join: "B" })),
  ],
  services: [
    { name: "Breakfast", times: range(10, 11.5) },
    { name: "Lunch", times: range(12, 16.5) },
    { name: "Dinner", times: range(17, 21) },
  ],
};

export const STATUSES = ["booked", "late", "seated", "finished", "cancelled", "noshow"] as const;
export const COUNTS_COVERS = new Set(["booked", "late", "seated", "finished"]);
export const HOLDS_SEATS = new Set(["booked", "late", "seated"]);

/* ------------------------------------------------------------------ time */

export const clock = { now: () => new Date() };
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function fromMins(m: number): string {
  const h = Math.floor(m / 60), mm = Math.round(m % 60);
  return `${String(h).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}
export const toMins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
export const isTime = (t: unknown): t is string => typeof t === "string" && TIME_RE.test(t);

export function isDate(d: unknown): d is string {
  if (typeof d !== "string" || !DATE_RE.test(d)) return false;
  const [y, m, dd] = d.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, dd));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === dd;
}
export function weekday(d: string): number {
  const [y, m, dd] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, dd)).getUTCDay();
}

// The weekday first-booking times start after New Year's Eve 2026 (breakfast runs as normal until then).
const FIRST_ONLINE_FROM = "2027-01-01";
/** Earlier than the first booking time for that weekday (e.g. breakfast not served): not offered at all. */
export function beforeFirst(s: Settings, date: string, t: string): boolean {
  if (date < FIRST_ONLINE_FROM) return false;
  const first = s.firstOnline[String(weekday(date))];
  return !!first && toMins(t) < toMins(first);
}

/** Later than the last online time for that weekday: shown on the website, but guests are asked to call. */
export function phoneOnly(s: Settings, date: string, t: string): boolean {
  const last = s.lastOnline[String(weekday(date))];
  return !!last && toMins(t) > toMins(last);
}
export function addDays(d: string, n: number): string {
  const [y, m, dd] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
}
/** Today's date and minutes past midnight in the UK. */
export function londonNow(): { date: string; mins: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(clock.now());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, mins: Number(get("hour")) * 60 + Number(get("minute")) };
}
export const stamp = () => clock.now().toISOString();

/* -------------------------------------------------------------- settings */

const int = (v: unknown, lo: number, hi: number, dflt: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

const tableName = (v: unknown) => String(v ?? "").replace(/[+,]/g, " ").replace(/\s+/g, " ").trim().slice(0, 12);
function cleanTables(list: unknown[]): Table[] {
  const out: Table[] = [];
  const seen = new Set<string>();
  for (const t of list.slice(0, 80)) {
    if (!t || typeof t !== "object") continue;
    const r = t as Partial<Table>;
    const name = tableName(r.name);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({
      name,
      seats: int(r.seats, 1, 30, 2),
      area: String(r.area ?? "").trim().slice(0, 24),
      join: String(r.join ?? "").trim().toUpperCase().slice(0, 4),
    });
  }
  return out;
}

export function cleanSettings(input: unknown): Settings {
  const s = (input && typeof input === "object" ? input : {}) as Partial<Settings>;
  const services: Service[] = [];
  if (Array.isArray(s.services)) {
    for (const sv of s.services.slice(0, 6)) {
      if (!sv || typeof sv !== "object") continue;
      const name = String((sv as Service).name ?? "").trim().slice(0, 24);
      const times = Array.isArray((sv as Service).times)
        ? [...new Set((sv as Service).times.filter(isTime))].sort().slice(0, 48)
        : [];
      if (name && times.length) services.push({ name, times });
    }
  }
  return {
    online: s.online === undefined ? DEFAULTS.online : !!s.online,
    slotCovers: int(s.slotCovers, 0, 500, DEFAULTS.slotCovers),
    capacity: int(s.capacity, 1, 1000, DEFAULTS.capacity),
    duration: int(s.duration, 15, 360, DEFAULTS.duration),
    maxOnline: int(s.maxOnline, 1, 50, DEFAULTS.maxOnline),
    daysAhead: int(s.daysAhead, 1, 730, DEFAULTS.daysAhead),
    minNotice: int(s.minNotice, 0, 2880, DEFAULTS.minNotice),
    closedWeekdays: Array.isArray(s.closedWeekdays)
      ? [...new Set(s.closedWeekdays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort()
      : [...DEFAULTS.closedWeekdays],
    services: services.length ? services : DEFAULTS.services.map((x) => ({ ...x, times: [...x.times] })),
    reminders: s.reminders === undefined ? DEFAULTS.reminders : !!s.reminders,
    tables: Array.isArray(s.tables) ? cleanTables(s.tables) : DEFAULTS.tables.map((t) => ({ ...t })),
    depositFrom: int(s.depositFrom, 0, 200, DEFAULTS.depositFrom),
    depositPerHead: int(s.depositPerHead, 1, 200, DEFAULTS.depositPerHead),
    depositHours: int(s.depositHours, 0, 720, DEFAULTS.depositHours),
    timeLimits:
      s.timeLimits && typeof s.timeLimits === "object" && !Array.isArray(s.timeLimits)
        ? Object.fromEntries(
            Object.entries(s.timeLimits as Record<string, unknown>)
              .filter(([t]) => isTime(t))
              .slice(0, 96)
              .map(([t, v]) => [t, int(v, 0, 500, DEFAULTS.slotCovers)]),
          )
        : { ...DEFAULTS.timeLimits },
    lastOnline:
      s.lastOnline && typeof s.lastOnline === "object" && !Array.isArray(s.lastOnline)
        ? Object.fromEntries(
            Object.entries(s.lastOnline as Record<string, unknown>).filter(([d, t]) => /^[0-6]$/.test(d) && isTime(t)) as [string, string][],
          )
        : { ...DEFAULTS.lastOnline },
    firstOnline:
      s.firstOnline && typeof s.firstOnline === "object" && !Array.isArray(s.firstOnline)
        ? Object.fromEntries(
            Object.entries(s.firstOnline as Record<string, unknown>).filter(([d, t]) => /^[0-6]$/.test(d) && isTime(t)) as [string, string][],
          )
        : { ...DEFAULTS.firstOnline },
  };
}

// One-off setup asked for by the owner on 26 Dec 2026, applied once to the saved settings:
//  - every table is held for two hours
//  - bench table 10 joins the other bench tables (7, 8, 9: group C); window table 11 stands alone, so only 12 and 14 join as the red pair
//  - "Seats in the restaurant" matches the tables
//  - the most guests starting in one time slot is lifted to the seat count (the kitchen can take it), so free tables decide
// Each change is made only if the value is still the old one. The tablet can change any of it afterwards.
const SETUP_MARK = "setup_2026_12_26";
const MONDAY_MARK = "last_online_monday_2026_12_27b"; // re-applied once: a tablet save had cleared Monday
let setupChecked = false;
export async function applySetup(db: DB) {
  if (setupChecked) return;
  const done = await db.prepare("SELECT 1 AS x FROM settings WHERE key = ?1").bind(SETUP_MARK).first();
  if (!done) {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'booking'").first<{ value: string }>();
    let saved: Record<string, unknown> = {};
    try {
      saved = row ? JSON.parse(row.value) : {};
    } catch {}
    const next = cleanSettings({ ...DEFAULTS, ...saved, duration: 120 });
    next.tables = next.tables.map((t) =>
      t.name === "10" && t.join === "D" ? { ...t, join: "C" } : t.name === "11" && t.join === "E" ? { ...t, join: "" } : t,
    );
    if (next.tables.length) {
      next.capacity = next.tables.reduce((n, t) => n + t.seats, 0);
      next.slotCovers = Math.max(next.slotCovers, next.capacity);
    }
    await saveSettings(db, next);
    await db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)").bind(SETUP_MARK, new Date().toISOString()).run();
  }
  // 27 Dec 2026: Mondays get the same 20:00 last online booking as Sundays (only if Monday has no time set yet).
  const mondayDone = await db.prepare("SELECT 1 AS x FROM settings WHERE key = ?1").bind(MONDAY_MARK).first();
  if (!mondayDone) {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'booking'").first<{ value: string }>();
    let saved: Record<string, unknown> = {};
    try {
      saved = row ? JSON.parse(row.value) : {};
    } catch {}
    const next = cleanSettings({ ...DEFAULTS, ...saved });
    if (!next.lastOnline["1"]) {
      next.lastOnline = { ...next.lastOnline, "1": "20:00" };
      await saveSettings(db, next);
    }
    await db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)").bind(MONDAY_MARK, new Date().toISOString()).run();
  }
  setupChecked = true;
}

export async function getSettings(db: DB): Promise<Settings> {
  await applySetup(db);
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'booking'").first<{ value: string }>();
  if (!row) return cleanSettings(DEFAULTS);
  try {
    return cleanSettings({ ...DEFAULTS, ...JSON.parse(row.value) });
  } catch {
    return cleanSettings(DEFAULTS);
  }
}

export async function saveSettings(db: DB, input: unknown): Promise<Settings> {
  const s = cleanSettings(input);
  await db
    .prepare("INSERT INTO settings (key, value) VALUES ('booking', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(s))
    .run();
  return s;
}

const allTimes = (s: Settings) => s.services.flatMap((x) => x.times);

/* ------------------------------------------------------------ day data */

export type Booking = {
  id: number;
  ref: string;
  date: string;
  time: string;
  mins: number;
  duration: number;
  guests: number;
  first: string;
  last: string;
  email: string;
  phone: string;
  occasion: string;
  notes: string;
  staff_note: string;
  table_no: string;
  newsletter: number;
  source: string;
  status: string;
  created_at: string;
  updated_at: string;
};
export const PUBLIC_COLS =
  "id, ref, date, time, mins, duration, guests, first, last, email, phone, occasion, notes, staff_note, table_no, newsletter, source, status, created_at, updated_at";

type DayRules = { closed: boolean; override: number | null; note: string; limits: Map<string, number> };

async function dayRules(db: DB, s: Settings, date: string): Promise<DayRules> {
  const d = await db.prepare("SELECT closed, note FROM days WHERE date = ?1").bind(date).first<{ closed: number | null; note: string }>();
  const lim = await db.prepare("SELECT time, covers FROM slot_limits WHERE date = ?1").bind(date).all<{ time: string; covers: number }>();
  const override = d && d.closed !== null && d.closed !== undefined ? Number(d.closed) : null;
  return {
    override,
    closed: override !== null ? override === 1 : s.closedWeekdays.includes(weekday(date)),
    note: d?.note ?? "",
    limits: new Map(lim.results.map((r) => [r.time, Number(r.covers)])),
  };
}

export async function dayBookings(db: DB, date: string): Promise<Booking[]> {
  const r = await db.prepare(`SELECT ${PUBLIC_COLS} FROM bookings WHERE date = ?1 ORDER BY mins, id`).bind(date).all<Booking>();
  return r.results;
}

/** Seats held at minute p (bookings still expected or sitting). */
function heldAt(bookings: Booking[], p: number, exclude?: number) {
  let n = 0;
  for (const b of bookings) if (b.id !== exclude && HOLDS_SEATS.has(b.status) && b.mins <= p && b.mins + b.duration > p) n += b.guests;
  return n;
}

export type Check = { ok: boolean; reason?: "slot" | "seats" | "tables"; covers: number; limit: number; peak: number; capacity: number };

/**
 * Can `guests` more people start at `time`? Checks the per-slot limit, the seat count and, when the floor plan is set,
 * that a real table (or tables from one join group) is free for the whole table time.
 * `paper` is the day's bookings with tables pencilled in (see onPaper); pass it when checking many times on one day.
 */
export function checkSlot(s: Settings, bookings: Booking[], limits: Map<string, number>, time: string, guests: number, exclude?: number, paper?: Booking[]): Check {
  const T = toMins(time);
  let covers = 0;
  for (const b of bookings) if (b.id !== exclude && b.time === time && COUNTS_COVERS.has(b.status)) covers += b.guests;
  const limit = limits.get(time) ?? s.timeLimits[time] ?? s.slotCovers;
  const points = [T];
  for (const b of bookings) if (b.id !== exclude && HOLDS_SEATS.has(b.status) && b.mins > T && b.mins < T + s.duration) points.push(b.mins);
  let peak = 0;
  for (const p of points) peak = Math.max(peak, heldAt(bookings, p, exclude));
  const out: Check = { ok: true, covers, limit, peak, capacity: s.capacity };
  if (covers + guests > limit) Object.assign(out, { ok: false, reason: "slot" });
  else if (peak + guests > s.capacity) Object.assign(out, { ok: false, reason: "seats" });
  else if (guests > 0 && s.tables.length && !tableFree(s, paper ?? onPaper(s, bookings, exclude), time, guests))
    Object.assign(out, { ok: false, reason: "tables" });
  return out;
}

/** True when `guests` more people still fit at that time on that day (slot limit and seats). */
export async function checkSlotFor(db: DB, date: string, time: string, guests: number, exclude?: number) {
  const s = await getSettings(db);
  const rules = await dayRules(db, s, date);
  return checkSlot(s, await dayBookings(db, date), rules.limits, time, guests, exclude).ok;
}

/* ---------------------------------------------------------------- tables */

export const splitTables = (v: unknown) =>
  String(v ?? "").split("+").map((s) => s.trim()).filter(Boolean);
const lc = (s: string) => s.toLowerCase();

/** Tables used, at any point in [start, start + dur), by other bookings that still hold seats. */
function busyTables(bookings: Booking[], start: number, dur: number, exclude?: number): Set<string> {
  const busy = new Set<string>();
  for (const b of bookings) {
    if (b.id === exclude || !HOLDS_SEATS.has(b.status) || !b.table_no) continue;
    if (b.mins < start + dur && b.mins + b.duration > start) for (const t of splitTables(b.table_no)) busy.add(lc(t));
  }
  return busy;
}

/**
 * Packing: how each table sits against its own bookings for a party starting at `start`.
 * "touch": this booking would sit back to back with another one (the table turns with no gap).
 * "strand": it would leave a gap on that table shorter than a table time, which nobody could book.
 * Tables are never refused for this; it only decides which free table a booking gets.
 */
function packFit(bookings: Booking[], start: number, dur: number, exclude?: number) {
  const ranges = new Map<string, { a: number; z: number }[]>();
  for (const b of bookings) {
    if (b.id === exclude || !HOLDS_SEATS.has(b.status) || !b.table_no) continue;
    for (const t of splitTables(b.table_no)) {
      const k = lc(t);
      if (!ranges.has(k)) ranges.set(k, []);
      ranges.get(k)!.push({ a: b.mins, z: b.mins + b.duration });
    }
  }
  const touch = new Set<string>(), strand = new Set<string>();
  for (const [k, list] of ranges) {
    const before = list.filter((r) => r.z <= start).sort((x, y) => y.z - x.z)[0];
    const after = list.filter((r) => r.a >= start + dur).sort((x, y) => x.a - y.a)[0];
    const gb = before ? start - before.z : -1, ga = after ? after.a - start - dur : -1;
    if (gb === 0 || ga === 0) touch.add(k);
    else if ((gb > 0 && gb < dur) || (ga > 0 && ga < dur)) strand.add(k);
  }
  return { touch, strand };
}

/**
 * The best free table for a party, or tables from one join group pushed together.
 * Smallest fit first; then tables that turn back to back, then tables that leave no unsellable gap;
 * then fewest seats left empty, fewest tables, and tables next to each other in the list.
 * Returns "" when nothing on the floor fits; the booking still stands and staff seat it by hand.
 */
export function pickTables(s: Settings, bookings: Booking[], time: string, guests: number, duration: number, exclude?: number): string {
  if (!s.tables.length) return "";
  const T = toMins(time);
  const busy = busyTables(bookings, T, duration, exclude);
  const pk = packFit(bookings, T, duration, exclude);
  const order = new Map(s.tables.map((t, i) => [lc(t.name), i]));
  const free = s.tables.filter((t) => !busy.has(lc(t.name)));
  const away = (t: Table) => (pk.touch.has(lc(t.name)) ? 0 : pk.strand.has(lc(t.name)) ? 2 : 1);
  const single = free
    .filter((t) => t.seats >= guests)
    .sort((a, b) => a.seats - b.seats || away(a) - away(b) || order.get(lc(a.name))! - order.get(lc(b.name))!)[0];
  if (single) return single.name;
  const groups = new Map<string, Table[]>();
  for (const t of free) if (t.join) groups.set(t.join, [...(groups.get(t.join) ?? []), t]);
  let best: { tables: Table[]; score: number } | null = null;
  for (const g of groups.values()) {
    const list = g.slice(0, 16);
    const walk = (from: number, picked: Table[], seats: number) => {
      if (picked.length >= 2 && seats >= guests) {
        const idx = picked.map((t) => order.get(lc(t.name))!);
        const score = (seats - guests) * 1000 + picked.reduce((n, t) => n + away(t), 0) * 100 + picked.length * 10 + (Math.max(...idx) - Math.min(...idx) - (picked.length - 1));
        if (!best || score < best.score) best = { tables: [...picked], score };
        return;
      }
      if (picked.length >= 4) return;
      for (let i = from; i < list.length; i++) walk(i + 1, [...picked, list[i]], seats + list[i].seats);
    };
    walk(0, [], 0);
  }
  if (!best) return "";
  return (best as { tables: Table[] }).tables
    .sort((a, b) => order.get(lc(a.name))! - order.get(lc(b.name))!)
    .map((t) => t.name)
    .join("+");
}

/**
 * The day's bookings that still hold seats, with a table pencilled in for any booking that has none yet
 * (earliest first), so unseated bookings still take up the floor when we look for a free table.
 */
export function onPaper(s: Settings, bookings: Booking[], exclude?: number): Booking[] {
  const live = bookings.filter((b) => b.id !== exclude && HOLDS_SEATS.has(b.status));
  if (!s.tables.length || live.every((b) => b.table_no)) return live;
  const out = live.filter((b) => b.table_no);
  for (const b of live.filter((x) => !x.table_no).sort((a, c) => a.mins - c.mins || a.id - c.id))
    out.push({ ...b, table_no: pickTables(s, out, b.time, b.guests, b.duration) });
  return out;
}

// The answer depends only on which tables are taken and the party size, so work each layout out once per request.
const fitCache = new WeakMap<Settings, Map<string, boolean>>();
/** Is a table (or pushed-together tables) free for `guests` for the whole table time from `time`? */
function tableFree(s: Settings, paper: Booking[], time: string, guests: number): boolean {
  const busy = busyTables(paper, toMins(time), s.duration);
  const key = `${guests}|${[...busy].sort().join(",")}`;
  let memo = fitCache.get(s);
  if (!memo) fitCache.set(s, (memo = new Map()));
  let fits = memo.get(key);
  if (fits === undefined) memo.set(key, (fits = pickTables(s, paper, time, guests, s.duration) !== ""));
  return fits;
}

/** Tables shared at the same time by two bookings that still hold seats, keyed by booking id. */
export function tableClashes(bookings: Booking[]): Map<number, string[]> {
  const out = new Map<number, string[]>();
  const live = bookings.filter((b) => HOLDS_SEATS.has(b.status) && b.table_no);
  for (const a of live)
    for (const b of live) {
      if (a.id === b.id || !(a.mins < b.mins + b.duration && b.mins < a.mins + a.duration)) continue;
      const shared = splitTables(a.table_no).filter((t) => splitTables(b.table_no).some((x) => lc(x) === lc(t)));
      if (shared.length) out.set(a.id, [...new Set([...(out.get(a.id) ?? []), ...shared])]);
    }
  return out;
}

const seatsAt = (s: Settings, tableNo: string) =>
  splitTables(tableNo).reduce((n, t) => n + (s.tables.find((x) => lc(x.name) === lc(t))?.seats ?? 0), 0);

/** Gives a table to one booking that has none yet. Returns the tables given, or "". */
export async function autoTable(db: DB, id: number): Promise<string> {
  const b = await db.prepare(`SELECT ${PUBLIC_COLS} FROM bookings WHERE id = ?1`).bind(id).first<Booking>();
  if (!b || b.table_no || !HOLDS_SEATS.has(b.status)) return b?.table_no ?? "";
  const s = await getSettings(db);
  const paper = onPaper(s, await dayBookings(db, b.date), b.id);
  const pick = pickTables(s, paper, b.time, b.guests, b.duration, b.id);
  if (pick) await db.prepare("UPDATE bookings SET table_no = ?2, updated_at = ?3 WHERE id = ?1 AND table_no = ''").bind(id, pick, stamp()).run();
  return pick;
}

/** Gives tables to every booking on a day that is still expected and has none, earliest first. */
export async function staffAssignDay(db: DB, input: Row) {
  if (!isDate(input.date)) return fail(400, "bad_date", "Pick a date.");
  const s = await getSettings(db);
  if (!s.tables.length) return fail(400, "no_tables", "Add your tables in Settings first.");
  const bookings = await dayBookings(db, input.date);
  let given = 0, left = 0;
  for (const b of bookings) {
    if (!HOLDS_SEATS.has(b.status) || b.table_no) continue;
    const pick = pickTables(s, bookings, b.time, b.guests, b.duration, b.id);
    if (!pick) { left++; continue; }
    b.table_no = pick;
    await db.prepare("UPDATE bookings SET table_no = ?2, updated_at = ?3 WHERE id = ?1").bind(b.id, pick, stamp()).run();
    given++;
  }
  return { status: 200, body: { ok: true, given, left } };
}

/* ------------------------------------------------------ public: availability */

export type Fail = { status: number; body: Row };
export const fail = (status: number, code: string, message: string, extra: Row = {}): Fail => ({ status, body: { ok: false, code, message, ...extra } });

function windowFor(s: Settings) {
  const now = londonNow();
  return { now, last: addDays(now.date, s.daysAhead) };
}

function timesFor(s: Settings, date: string, guests: number, rules: DayRules, bookings: Booking[]) {
  const { now } = windowFor(s);
  const cutoff = date === now.date ? now.mins + s.minNotice : -1;
  const paper = onPaper(s, bookings);
  return s.services.map((sv) => ({
    name: sv.name,
    times: sv.times.filter((t) => !beforeFirst(s, date, t)).map((t) => {
      const open = toMins(t) >= cutoff;
      const phone = phoneOnly(s, date, t);
      const ok = open && !phone && checkSlot(s, bookings, rules.limits, t, guests, undefined, paper).ok;
      // Turned off on the tablet ("blocked online"), or after that weekday's last online time:
      // the website still shows it and asks the guest to call.
      const call = open && !ok && (phone || rules.limits.get(t) === 0);
      return { time: t, ok, call };
    }),
  })).filter((sv) => sv.times.length);
}

export async function publicSlots(db: DB, date: unknown, guestsIn: unknown) {
  const s = await getSettings(db);
  const guests = Number(guestsIn);
  if (!isDate(date)) return fail(400, "bad_date", "Please choose a date.");
  if (!Number.isInteger(guests) || guests < 1) return fail(400, "bad_guests", "Please choose how many guests.");
  if (guests > s.maxOnline) return fail(400, "party_size", `For more than ${s.maxOnline} guests, please call us.`);
  const base = { ok: true, date, guests, services: [] as ReturnType<typeof timesFor> };
  if (!s.online) return { status: 200, body: { ...base, open: false, reason: "paused" } };
  const { now, last } = windowFor(s);
  if (date < now.date || date > last) return { status: 200, body: { ...base, open: false, reason: "out_of_range" } };
  const rules = await dayRules(db, s, date);
  if (rules.closed) return { status: 200, body: { ...base, open: false, reason: "closed" } };
  const services = timesFor(s, date, guests, rules, await dayBookings(db, date));
  const any = services.some((x) => x.times.some((t) => t.ok));
  return { status: 200, body: { ...base, open: true, full: !any, services } };
}

/** True as soon as one time that day is open online, or turned off on the tablet (bookable by phone). */
function dayHasRoom(s: Settings, date: string, guests: number, limits: Map<string, number>, bookings: Booking[], now: { date: string; mins: number }) {
  const cutoff = date === now.date ? now.mins + s.minNotice : -1;
  const paper = onPaper(s, bookings);
  for (const sv of s.services)
    for (const t of sv.times) {
      if (toMins(t) < cutoff || beforeFirst(s, date, t)) continue;
      if (limits.get(t) === 0 || phoneOnly(s, date, t) || checkSlot(s, bookings, limits, t, guests, undefined, paper).ok) return true;
    }
  return false;
}

/** Booking rules plus every date in the booking window that is closed or full for this party size. */
export async function publicCalendar(db: DB, guestsIn: unknown) {
  const s = await getSettings(db);
  let guests = Number(guestsIn);
  if (!Number.isInteger(guests) || guests < 1) guests = 1;
  guests = Math.min(guests, s.maxOnline);
  const { now, last } = windowFor(s);
  const body = {
    ok: true,
    today: now.date,
    last,
    online: s.online,
    maxOnline: s.maxOnline,
    depositFrom: s.depositFrom,
    depositPerHead: s.depositPerHead,
    depositHours: s.depositHours,
    daysAhead: s.daysAhead,
    minNotice: s.minNotice,
    duration: s.duration,
    closedWeekdays: s.closedWeekdays,
    services: s.services,
    days: {} as Record<string, "closed" | "full">,
  };
  if (!s.online) return { status: 200, body };
  const [overrides, limits, bookings] = await Promise.all([
    db.prepare("SELECT date, closed FROM days WHERE date BETWEEN ?1 AND ?2").bind(now.date, last).all<{ date: string; closed: number | null }>(),
    db.prepare("SELECT date, time, covers FROM slot_limits WHERE date BETWEEN ?1 AND ?2").bind(now.date, last).all<{ date: string; time: string; covers: number }>(),
    db
      .prepare(`SELECT ${PUBLIC_COLS} FROM bookings WHERE date BETWEEN ?1 AND ?2 AND status IN ('booked','late','seated','finished')`)
      .bind(now.date, last)
      .all<Booking>(),
  ]);
  const ov = new Map(overrides.results.filter((r) => r.closed !== null).map((r) => [r.date, Number(r.closed)]));
  const lim = new Map<string, Map<string, number>>();
  for (const r of limits.results) {
    if (!lim.has(r.date)) lim.set(r.date, new Map());
    lim.get(r.date)!.set(r.time, Number(r.covers));
  }
  const byDate = new Map<string, Booking[]>();
  for (const b of bookings.results) {
    if (!byDate.has(b.date)) byDate.set(b.date, []);
    byDate.get(b.date)!.push(b);
  }
  for (let d = now.date; d <= last; d = addDays(d, 1)) {
    const o = ov.get(d);
    const closed = o !== undefined ? o === 1 : s.closedWeekdays.includes(weekday(d));
    if (closed) {
      body.days[d] = "closed";
      continue;
    }
    const limits = lim.get(d) ?? new Map<string, number>();
    if (!dayHasRoom(s, d, guests, limits, byDate.get(d) ?? [], now)) body.days[d] = "full";
  }
  return { status: 200, body };
}

/* ------------------------------------------------------ public: create booking */

/** The deposit a party of this size pays, in pence (0 when none is needed). */
export const depositPence = (s: Settings, guests: number) =>
  s.depositFrom > 0 && guests >= s.depositFrom ? guests * s.depositPerHead * 100 : 0;

const REF_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export function newRef(): string {
  const r = crypto.getRandomValues(new Uint8Array(6));
  let out = "TB-";
  for (const x of r) out += REF_CHARS[x % REF_CHARS.length];
  return out;
}
export const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, max) : "");
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export async function createOnline(db: DB, input: Row, ipHash: string) {
  const s = await getSettings(db);
  if (str(input.company, 200) || str(input._honey, 200)) return fail(400, "rejected", "Sorry, we could not take that booking.");
  const date = input.date, time = input.time, guests = Number(input.guests);
  const first = str(input.first, 60), last = str(input.last, 60), email = str(input.email, 120), phone = str(input.phone, 30);
  const occasion = str(input.occasion, 30), notes = str(input.notes, 600);
  if (!isDate(date)) return fail(400, "bad_date", "Please choose a date.");
  if (!isTime(time) || !allTimes(s).includes(time)) return fail(400, "bad_time", "Please choose a time.");
  if (isDate(date) && beforeFirst(s, date, time))
    return fail(409, "first", `Our first booking that day is ${s.firstOnline[String(weekday(date))]}. Please choose a later time.`, { services: [] });
  if (isDate(date) && phoneOnly(s, date, time))
    return fail(409, "phone", `Please call the restaurant on 01829 863469 to book ${time}.`, { services: [] });
  if (!Number.isInteger(guests) || guests < 1) return fail(400, "bad_guests", "Please choose how many guests.");
  if (guests > s.maxOnline) return fail(400, "party_size", `For more than ${s.maxOnline} guests, please call us.`);
  if (!first || !last) return fail(400, "bad_name", "Please add your first and last name.");
  if (!EMAIL_RE.test(email)) return fail(400, "bad_email", "Please check your email address.");
  if (phone.replace(/\D/g, "").length < 10) return fail(400, "bad_phone", "Please add a UK mobile number.");
  if (!s.online) return fail(409, "paused", "Online booking is paused just now. Please call us.");

  const { now, last: lastDay } = windowFor(s);
  if (date < now.date || date > lastDay) return fail(409, "out_of_range", "That date is not open for online booking.");
  const rules = await dayRules(db, s, date);
  if (rules.closed) return fail(409, "closed", "We are not taking online bookings on that day.");
  if (date === now.date && toMins(time) < now.mins + s.minNotice) return fail(409, "too_soon", "That time is too soon to book online. Please call us.");

  // Same guest, same slot, already booked: hand back the existing booking (double taps, retries).
  const dup = await db
    .prepare("SELECT id, ref, date, time, guests, first FROM bookings WHERE date = ?1 AND time = ?2 AND lower(email) = lower(?3) AND status IN ('booked','late','seated')")
    .bind(date, time, email)
    .first<Row>();
  if (dup) return { status: 200, body: { ok: true, duplicate: true, booking: dup } };

  if (ipHash) {
    const since = new Date(clock.now().getTime() - 3600_000).toISOString();
    const n = await db.prepare("SELECT COUNT(*) AS n FROM bookings WHERE ip = ?1 AND created_at > ?2").bind(ipHash, since).first<{ n: number }>();
    if ((n?.n ?? 0) >= 6) return fail(429, "too_many", "Too many bookings from this connection. Please call us.");
  }

  if (s.tables.length) {
    const day = await dayBookings(db, date);
    if (!pickTables(s, onPaper(s, day), time, guests, s.duration))
      return fail(409, "full", "Sorry, that time has just been taken. Please pick another.", { services: timesFor(s, date, guests, rules, day) });
  }

  const limit = rules.limits.get(time) ?? s.timeLimits[time] ?? s.slotCovers;
  const T = toMins(time), at = stamp();
  // One statement, so the limit check and the insert cannot be split by another booking.
  const sql = `
    INSERT INTO bookings (ref, date, time, mins, duration, guests, first, last, email, phone, occasion, notes, newsletter, source, status, ip, created_at, updated_at)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 'online', 'booked', ?14, ?15, ?15
    WHERE (SELECT COALESCE(SUM(guests), 0) FROM bookings WHERE date = ?2 AND time = ?3 AND status IN ('booked','late','seated','finished')) + ?6 <= ?16
      AND NOT EXISTS (
        SELECT 1 FROM (
          SELECT ?4 AS p
          UNION SELECT mins FROM bookings WHERE date = ?2 AND status IN ('booked','late','seated') AND mins > ?4 AND mins < ?4 + ?5
        ) AS pts
        WHERE (SELECT COALESCE(SUM(b.guests), 0) FROM bookings AS b
               WHERE b.date = ?2 AND b.status IN ('booked','late','seated') AND b.mins <= pts.p AND b.mins + b.duration > pts.p) + ?6 > ?17
      )`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const ref = newRef();
    try {
      const r = await db
        .prepare(sql)
        .bind(ref, date, time, T, s.duration, guests, first, last, email, phone, occasion, notes, input.newsletter ? 1 : 0, ipHash, at, limit, s.capacity)
        .run();
      if ((r.meta.changes ?? 0) < 1) {
        const fresh = timesFor(s, date, guests, rules, await dayBookings(db, date));
        return fail(409, "full", "Sorry, that time has just been taken. Please pick another.", { services: fresh });
      }
      const id = Number(r.meta.last_row_id);
      if (id) await autoTable(db, id).catch(() => "");
      const deposit = depositPence(s, guests);
      return { status: 200, body: { ok: true, booking: { id, ref, date, time, guests, first, duration: s.duration }, ...(deposit ? { deposit } : {}) } };
    } catch (e) {
      if (!/UNIQUE/i.test(String(e))) throw e;
    }
  }
  return fail(500, "ref", "We could not save that booking. Please try again.");
}

export async function cancelOnline(db: DB, input: Row) {
  const ref = str(input.ref, 20).toUpperCase(), email = str(input.email, 120);
  if (!ref || !email) return fail(400, "bad_input", "Please give your booking reference and email.");
  const r = await db
    .prepare("UPDATE bookings SET status = 'cancelled', updated_at = ?3 WHERE ref = ?1 AND lower(email) = lower(?2) AND status IN ('booked','late') AND date >= ?4")
    .bind(ref, email, stamp(), londonNow().date)
    .run();
  if ((r.meta.changes ?? 0) < 1) return fail(404, "not_found", "We could not find an upcoming booking with those details.");
  return { status: 200, body: { ok: true, ref } };
}

/* --------------------------------------------------------------- staff */

export async function staffDay(db: DB, date: string) {
  const s = await getSettings(db);
  const [rules, bookings] = await Promise.all([dayRules(db, s, date), dayBookings(db, date)]);
  const times = [...new Set([...allTimes(s), ...bookings.map((b) => b.time)])].sort();
  const serviceOf = (t: string) => s.services.find((x) => x.times.includes(t))?.name ?? "Other";
  const slots = times.map((t) => {
    const c = checkSlot(s, bookings, rules.limits, t, 0);
    const T = toMins(t);
    return {
      time: t,
      service: serviceOf(t),
      covers: c.covers,
      limit: c.limit,
      custom: rules.limits.has(t),
      phone: phoneOnly(s, date, t), // after that weekday's last online time: guests are asked to call
      early: beforeFirst(s, date, t), // before that weekday's first booking time (e.g. no breakfast)
      held: heldAt(bookings, T),
      bookings: bookings.filter((b) => b.time === t && COUNTS_COVERS.has(b.status)).length,
    };
  });
  const live = bookings.filter((b) => COUNTS_COVERS.has(b.status));
  const sum = (arr: Booking[]) => arr.reduce((n, b) => n + b.guests, 0);
  const clashes = tableClashes(bookings);
  for (const b of bookings as (Booking & { clash?: string[]; tableSeats?: number })[]) {
    if (clashes.has(b.id)) b.clash = clashes.get(b.id);
    if (b.table_no) b.tableSeats = seatsAt(s, b.table_no);
  }
  return {
    ok: true,
    date,
    today: londonNow().date,
    closed: rules.closed,
    override: rules.override,
    weekdayClosed: s.closedWeekdays.includes(weekday(date)),
    note: rules.note,
    settings: s,
    slots,
    bookings,
    totals: {
      covers: sum(live),
      bookings: live.length,
      waiting: sum(bookings.filter((b) => b.status === "booked" || b.status === "late")),
      late: bookings.filter((b) => b.status === "late").length,
      seated: sum(bookings.filter((b) => b.status === "seated")),
      finished: sum(bookings.filter((b) => b.status === "finished")),
      cancelled: bookings.filter((b) => b.status === "cancelled").length,
      noshow: bookings.filter((b) => b.status === "noshow").length,
      online: live.filter((b) => b.source === "online").length,
      untabled: s.tables.length ? bookings.filter((b) => HOLDS_SEATS.has(b.status) && !b.table_no).length : 0,
      peak: Math.max(0, ...slots.map((x) => x.held)),
      capacity: s.capacity,
    },
  };
}

export async function staffRange(db: DB, from: string, days: number) {
  const s = await getSettings(db);
  const to = addDays(from, days - 1);
  const [counts, overrides] = await Promise.all([
    db
      .prepare("SELECT date, COUNT(*) AS n, SUM(guests) AS covers FROM bookings WHERE date BETWEEN ?1 AND ?2 AND status IN ('booked','late','seated','finished') GROUP BY date")
      .bind(from, to)
      .all<{ date: string; n: number; covers: number }>(),
    db.prepare("SELECT date, closed FROM days WHERE date BETWEEN ?1 AND ?2").bind(from, to).all<{ date: string; closed: number | null }>(),
  ]);
  const c = new Map(counts.results.map((r) => [r.date, r]));
  const o = new Map(overrides.results.filter((r) => r.closed !== null).map((r) => [r.date, Number(r.closed)]));
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = addDays(from, i);
    const ov = o.get(d);
    out.push({
      date: d,
      bookings: Number(c.get(d)?.n ?? 0),
      covers: Number(c.get(d)?.covers ?? 0),
      closed: ov !== undefined ? ov === 1 : s.closedWeekdays.includes(weekday(d)),
    });
  }
  return { ok: true, days: out };
}

export async function staffPulse(db: DB, since: number) {
  // The stamp moves whenever a booking or the waiting list changes, so other tablets refresh.
  const top = await db
    .prepare(
      `SELECT (SELECT COALESCE(MAX(id), 0) FROM bookings) AS maxId,
              max((SELECT COALESCE(MAX(updated_at), '') FROM bookings), (SELECT COALESCE(MAX(updated_at), '') FROM waitlist), (SELECT COALESCE(MAX(updated_at), '') FROM deposits)) AS stamp`,
    )
    .first<{ maxId: number; stamp: string }>();
  const fresh = since > 0
    ? (await db.prepare(`SELECT ${PUBLIC_COLS} FROM bookings WHERE id > ?1 AND source = 'online' AND id NOT IN (SELECT booking_id FROM deposits WHERE status = 'due' AND hold_until IS NOT NULL) ORDER BY id LIMIT 20`).bind(since).all<Booking>()).results
    : [];
  return { ok: true, maxId: Number(top?.maxId ?? 0), stamp: String(top?.stamp ?? ""), fresh };
}

export async function staffRecent(db: DB) {
  const r = await db.prepare(`SELECT ${PUBLIC_COLS} FROM bookings WHERE source = 'online' ORDER BY id DESC LIMIT 30`).all<Booking>();
  return { ok: true, bookings: r.results };
}

export async function staffSearch(db: DB, q: string) {
  const term = q.trim().slice(0, 60);
  if (term.length < 2) return { ok: true, bookings: [] };
  const like = `%${term.replace(/[%_]/g, "")}%`;
  // only treat the search as a phone number when it has no letters in it
  const digits = /[a-z]/i.test(term) ? "" : term.replace(/\D/g, "").length >= 3 ? term.replace(/\D/g, "") : "";
  const r = await db
    .prepare(
      `SELECT ${PUBLIC_COLS} FROM bookings
       WHERE first || ' ' || last LIKE ?1 OR email LIKE ?1 OR ref LIKE ?1 OR (?2 <> '' AND replace(replace(phone, ' ', ''), '+44', '0') LIKE ?3)
       ORDER BY date DESC, mins DESC LIMIT 40`,
    )
    .bind(like, digits, `%${digits.replace(/^44/, "0")}%`)
    .all<Booking>();
  return { ok: true, bookings: r.results };
}

function overMessage(c: Check) {
  return c.reason === "slot"
    ? `That slot already has ${c.covers} of ${c.limit} covers.`
    : c.reason === "tables"
      ? `No table that fits this party is free for the full table time from then.`
      : `The restaurant would be over its ${c.capacity} seats at that time.`;
}

export async function staffCreate(db: DB, input: Row) {
  const s = await getSettings(db);
  const date = input.date, time = input.time, guests = Number(input.guests);
  const source = input.source === "walkin" ? "walkin" : "phone";
  if (!isDate(date)) return fail(400, "bad_date", "Pick a date.");
  if (!isTime(time)) return fail(400, "bad_time", "Pick a time.");
  if (!Number.isInteger(guests) || guests < 1 || guests > 200) return fail(400, "bad_guests", "Guests must be between 1 and 200.");
  const first = str(input.first, 60) || (source === "walkin" ? "Walk-in" : "");
  if (!first && !str(input.last, 60)) return fail(400, "bad_name", "Add a name.");
  // Walk-ins are already standing at the door, so staff judge the room themselves.
  if (!input.force && source !== "walkin") {
    const rules = await dayRules(db, s, date);
    const c = checkSlot(s, await dayBookings(db, date), rules.limits, time, guests);
    if (!c.ok) return fail(409, "over", overMessage(c), { check: c });
  }
  const at = stamp();
  for (let attempt = 0; attempt < 4; attempt++) {
    const ref = newRef();
    try {
      const r = await db
        .prepare(
          `INSERT INTO bookings (ref, date, time, mins, duration, guests, first, last, email, phone, occasion, notes, staff_note, table_no, newsletter, source, status, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0, ?15, ?16, ?17, ?17)`,
        )
        .bind(
          ref, date, time, toMins(time), s.duration, guests, first, str(input.last, 60), str(input.email, 120), str(input.phone, 30),
          str(input.occasion, 30), str(input.notes, 600), str(input.staff_note, 600), input.table_no === "auto" ? "" : str(input.table_no, 40), source,
          source === "walkin" ? "seated" : "booked", at,
        )
        .run();
      const id = Number(r.meta.last_row_id);
      const table = !str(input.table_no, 40) || input.table_no === "auto" ? await autoTable(db, id).catch(() => "") : str(input.table_no, 40);
      return { status: 200, body: { ok: true, id, ref, table } };
    } catch (e) {
      if (!/UNIQUE/i.test(String(e))) throw e;
    }
  }
  return fail(500, "ref", "Could not save. Try again.");
}

const EDITABLE = ["first", "last", "email", "phone", "occasion", "notes", "staff_note", "table_no"] as const;
const LIMITS: Record<string, number> = { first: 60, last: 60, email: 120, phone: 30, occasion: 30, notes: 600, staff_note: 600, table_no: 40 };

export async function staffUpdate(db: DB, input: Row) {
  const id = Number(input.id);
  const cur = await db.prepare(`SELECT ${PUBLIC_COLS} FROM bookings WHERE id = ?1`).bind(id).first<Booking>();
  if (!cur) return fail(404, "not_found", "That booking no longer exists.");
  const next: Booking = { ...cur };
  const reTable = input.table_no === "auto";
  for (const k of EDITABLE) if (typeof input[k] === "string" && !(k === "table_no" && reTable)) (next as Record<string, unknown>)[k] = str(input[k], LIMITS[k]);
  if (input.status !== undefined) {
    if (!STATUSES.includes(input.status as (typeof STATUSES)[number])) return fail(400, "bad_status", "Unknown status.");
    next.status = String(input.status);
  }
  if (input.date !== undefined) {
    if (!isDate(input.date)) return fail(400, "bad_date", "Pick a date.");
    next.date = input.date;
  }
  if (input.time !== undefined) {
    if (!isTime(input.time)) return fail(400, "bad_time", "Pick a time.");
    next.time = input.time;
    next.mins = toMins(input.time);
  }
  if (input.guests !== undefined) {
    const g = Number(input.guests);
    if (!Number.isInteger(g) || g < 1 || g > 200) return fail(400, "bad_guests", "Guests must be between 1 and 200.");
    next.guests = g;
  }
  const moved = next.date !== cur.date || next.time !== cur.time || next.guests > cur.guests;
  const revived = !COUNTS_COVERS.has(cur.status) && COUNTS_COVERS.has(next.status);
  if ((moved || revived) && HOLDS_SEATS.has(next.status) && !input.force) {
    const s = await getSettings(db);
    const rules = await dayRules(db, s, next.date);
    const c = checkSlot(s, await dayBookings(db, next.date), rules.limits, next.time, next.guests, id);
    if (!c.ok) return fail(409, "over", overMessage(c), { check: c });
  }
  await db
    .prepare(
      `UPDATE bookings SET date = ?2, time = ?3, mins = ?4, guests = ?5, first = ?6, last = ?7, email = ?8, phone = ?9, occasion = ?10,
       notes = ?11, staff_note = ?12, table_no = ?13, status = ?14, updated_at = ?15 WHERE id = ?1`,
    )
    .bind(id, next.date, next.time, next.mins, next.guests, next.first, next.last, next.email, next.phone, next.occasion, next.notes, next.staff_note, reTable ? "" : next.table_no, next.status, stamp())
    .run();
  const table = reTable ? await autoTable(db, id) : next.table_no;
  return { status: 200, body: { ok: true, table } };
}

export async function staffSetDay(db: DB, input: Row) {
  if (!isDate(input.date)) return fail(400, "bad_date", "Pick a date.");
  const cur = await db.prepare("SELECT closed, note FROM days WHERE date = ?1").bind(input.date).first<{ closed: number | null; note: string }>();
  // closed: true = no online bookings, false = open even on a usual closed day, null = follow the weekly pattern
  const closed = !("closed" in input) ? cur?.closed ?? null : input.closed === null ? null : input.closed ? 1 : 0;
  const note = typeof input.note === "string" ? str(input.note, 300) : cur?.note ?? "";
  await db
    .prepare("INSERT INTO days (date, closed, note) VALUES (?1, ?2, ?3) ON CONFLICT(date) DO UPDATE SET closed = excluded.closed, note = excluded.note")
    .bind(input.date, closed, note)
    .run();
  return { status: 200, body: { ok: true } };
}

export async function staffSetSlot(db: DB, input: Row) {
  if (!isDate(input.date) || !isTime(input.time)) return fail(400, "bad_slot", "Pick a slot.");
  if (input.covers === null || input.covers === undefined || input.covers === "") {
    await db.prepare("DELETE FROM slot_limits WHERE date = ?1 AND time = ?2").bind(input.date, input.time).run();
  } else {
    const n = int(input.covers, 0, 500, 0);
    await db
      .prepare("INSERT INTO slot_limits (date, time, covers) VALUES (?1, ?2, ?3) ON CONFLICT(date, time) DO UPDATE SET covers = excluded.covers")
      .bind(input.date, input.time, n)
      .run();
  }
  return { status: 200, body: { ok: true } };
}
