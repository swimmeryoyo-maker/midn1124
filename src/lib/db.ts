import { getWeekDates, getWeekKey, getWeekOffset } from './time';

export interface ProjectSegment {
  name: string;
  members: string[];
}

export const DEFAULT_SEGMENT_NAMES = ['A melo', 'B melo', 'C melo', 'Last'] as const;

export interface ProjectRecord {
  id: string;
  category: string;
  title: string;
  main_leader: string;
  sub_leader: string;
  song: string;
  members: string[];
  shoot_date: string;
  stick_info: string;
  segments: ProjectSegment[];
  a_melo: string[];
  b_melo: string[];
  c_melo: string[];
  last: string[];
  pinned: boolean;
  sort_order: number;
}

export type DayAttendanceStatus = 'ontime' | 'late' | 'absent';

export interface DayScheduleEntry {
  status: DayAttendanceStatus;
  time?: string;
}

export type WeekSchedule = Record<string, DayScheduleEntry>;

export interface AvailabilityRecord {
  week_key: string;
  username: string;
  days: string[];
  schedule: WeekSchedule;
  absent: boolean;
  note: string;
  updated_at: string;
}

interface RawProjectRow {
  id: string;
  category: string;
  title: string;
  main_leader: string;
  sub_leader: string;
  song: string;
  members: string;
  shoot_date: string;
  stick_info: string;
  a_melo: string;
  b_melo: string;
  c_melo: string;
  last_melo: string;
  segments?: string | null;
  pinned: number;
  sort_order: number;
}

interface RawAvailabilityRow {
  week_key: string;
  username: string;
  days: string;
  absent: number;
  note: string;
  updated_at: string;
}

let projectSegmentsSchemaPromise: Promise<void> | null = null;

/**
 * Ensures `projects.segments` exists in D1 even if migration 0004 has not been
 * manually applied to remote D1 yet.
 */
export function ensureProjectSegmentsSchema(db: D1Database): Promise<void> {
  if (!projectSegmentsSchemaPromise) {
    projectSegmentsSchemaPromise = db
      .prepare('PRAGMA table_info(projects)')
      .all<{ name: string }>()
      .then(async ({ results }) => {
        const hasSegments = results.some((col) => col.name === 'segments');
        if (!hasSegments) {
          try {
            await db
              .prepare("ALTER TABLE projects ADD COLUMN segments TEXT NOT NULL DEFAULT ''")
              .run();
          } catch (err) {
            if (!String(err).toLowerCase().includes('duplicate column')) {
              throw err;
            }
          }
        }
      })
      .catch((err) => {
        projectSegmentsSchemaPromise = null;
        throw err;
      });
  }
  return projectSegmentsSchemaPromise;
}

function cleanStringArray(val: unknown): string[] {
  if (Array.isArray(val)) {
    return Array.from(new Set(val.map((x) => String(x).trim()).filter(Boolean)));
  }
  if (typeof val === 'string') {
    return Array.from(
      new Set(
        val
          .replace(/、/g, ',')
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)
      )
    );
  }
  return [];
}

export function parseSegmentsInput(
  rawSegments: unknown,
  fallbackLegacy?: {
    a_melo?: unknown;
    b_melo?: unknown;
    c_melo?: unknown;
    last?: unknown;
  }
): ProjectSegment[] {
  if (Array.isArray(rawSegments)) {
    const cleaned: ProjectSegment[] = [];
    for (let i = 0; i < rawSegments.length; i++) {
      const item = rawSegments[i];
      if (!item || typeof item !== 'object') continue;
      const obj = item as { name?: unknown; members?: unknown };
      const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 40) : '';
      const members = cleanStringArray(obj.members);
      if (!name && members.length === 0) continue;
      cleaned.push({
        name: name || `段落 ${cleaned.length + 1}`,
        members,
      });
    }
    return cleaned;
  }

  if (fallbackLegacy) {
    return [
      { name: DEFAULT_SEGMENT_NAMES[0], members: cleanStringArray(fallbackLegacy.a_melo) },
      { name: DEFAULT_SEGMENT_NAMES[1], members: cleanStringArray(fallbackLegacy.b_melo) },
      { name: DEFAULT_SEGMENT_NAMES[2], members: cleanStringArray(fallbackLegacy.c_melo) },
      { name: DEFAULT_SEGMENT_NAMES[3], members: cleanStringArray(fallbackLegacy.last) },
    ];
  }

  return [];
}

export function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((x) => String(x).trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

export function mapProjectRow(row: RawProjectRow): ProjectRecord {
  const legacyA = parseJsonArray(row.a_melo);
  const legacyB = parseJsonArray(row.b_melo);
  const legacyC = parseJsonArray(row.c_melo);
  const legacyLast = parseJsonArray(row.last_melo);

  let segments: ProjectSegment[] | null = null;
  if (row.segments && row.segments.trim()) {
    try {
      const parsed = JSON.parse(row.segments);
      if (Array.isArray(parsed)) {
        segments = parseSegmentsInput(parsed);
      }
    } catch {
      // fall back to legacy columns below
    }
  }

  if (segments === null) {
    segments = [
      { name: DEFAULT_SEGMENT_NAMES[0], members: legacyA },
      { name: DEFAULT_SEGMENT_NAMES[1], members: legacyB },
      { name: DEFAULT_SEGMENT_NAMES[2], members: legacyC },
      { name: DEFAULT_SEGMENT_NAMES[3], members: legacyLast },
    ];
  }

  return {
    id: row.id,
    category: row.category,
    title: row.title,
    main_leader: row.main_leader,
    sub_leader: row.sub_leader || '',
    song: row.song || '',
    members: parseJsonArray(row.members),
    shoot_date: row.shoot_date || '',
    stick_info: row.stick_info || '',
    segments,
    a_melo: segments[0]?.members || [],
    b_melo: segments[1]?.members || [],
    c_melo: segments[2]?.members || [],
    last: segments[3]?.members || [],
    pinned: Boolean(row.pinned),
    sort_order: row.sort_order,
  };
}

export function parseAvailabilitySchedule(
  raw: string | null | undefined,
  legacyAbsent = false,
  allowedDates?: string[]
): { schedule: WeekSchedule; days: string[]; absent: boolean } {
  const allowedSet = allowedDates ? new Set(allowedDates) : null;
  const schedule: WeekSchedule = {};

  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        if (!legacyAbsent) {
          for (const item of parsed) {
            const d = String(item).trim();
            if (!d) continue;
            if (allowedSet && !allowedSet.has(d)) continue;
            schedule[d] = { status: 'ontime' };
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
          const d = key.trim();
          if (!d) continue;
          if (allowedSet && !allowedSet.has(d)) continue;
          if (!val || typeof val !== 'object') continue;
          const entry = val as { status?: unknown; time?: unknown };
          const status = entry.status;
          if (status === 'ontime' || status === 'absent') {
            schedule[d] = { status };
          } else if (status === 'late') {
            schedule[d] = {
              status: 'late',
              time: typeof entry.time === 'string' ? entry.time.trim() : '',
            };
          }
        }
      }
    } catch {
      // ignore malformed JSON
    }
  }

  if (legacyAbsent && Object.keys(schedule).length === 0 && allowedDates) {
    for (const d of allowedDates) {
      schedule[d] = { status: 'absent' };
    }
  }

  const entries = Object.entries(schedule);
  const days = entries
    .filter(([, e]) => e.status === 'ontime' || e.status === 'late')
    .map(([d]) => d);

  const absent =
    entries.length > 0
      ? days.length === 0 && entries.every(([, e]) => e.status === 'absent')
      : Boolean(legacyAbsent);

  return { schedule, days, absent };
}

export function mapAvailabilityRow(row: RawAvailabilityRow): AvailabilityRecord {
  const parsed = parseAvailabilitySchedule(row.days, Boolean(row.absent));
  return {
    week_key: row.week_key,
    username: row.username,
    days: parsed.days,
    schedule: parsed.schedule,
    absent: parsed.absent,
    note: row.note || '',
    updated_at: row.updated_at || '',
  };
}

export const EXCLUDED_MANPOWER_ACCOUNTS = new Set(['midnight']);

export function isExcludedFromManpower(username: string): boolean {
  return EXCLUDED_MANPOWER_ACCOUNTS.has(username.trim().toLowerCase());
}

export async function getMemberList(db: D1Database): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT username FROM users ORDER BY created_at ASC, username ASC')
    .all<{ username: string }>();
  return results.map((r) => r.username).filter((u) => !isExcludedFromManpower(u));
}

export async function getProjects(db: D1Database, category?: string): Promise<ProjectRecord[]> {
  await ensureProjectSegmentsSchema(db);
  const hasFilter = category && category !== '全部';
  const stmt = hasFilter
    ? db
        .prepare('SELECT * FROM projects WHERE category = ? ORDER BY pinned DESC, sort_order DESC')
        .bind(category)
    : db.prepare('SELECT * FROM projects ORDER BY pinned DESC, sort_order DESC');

  const { results } = await stmt.all<RawProjectRow>();
  return results.map(mapProjectRow);
}

export type AvailabilityCellStatus = 'ontime' | 'late' | 'absent' | 'empty';

export interface AvailabilityMatrixCell {
  status: AvailabilityCellStatus;
  time?: string;
}

export interface AvailabilityMatrixRow {
  username: string;
  hasSubmitted: boolean;
  note: string;
  updated_at: string;
  cells: AvailabilityMatrixCell[];
}

export async function getAvailabilityForWeek(
  db: D1Database,
  weekType: string,
  preloadedMembers?: string[]
): Promise<{
  weekKey: string;
  weekLabel: string;
  weekDates: string[];
  members: string[];
  records: AvailabilityRecord[];
  matrix: AvailabilityMatrixRow[];
  dateCounts: number[];
  byDate: Array<{ date: string; attendeesText: string }>;
}> {
  const offset = getWeekOffset(weekType);
  const weekDates = getWeekDates(offset);
  const weekKey = getWeekKey(offset);
  const weekLabel = offset === 0 ? '當週人力' : '下週調查表';

  const [rawMembers, availQuery] = await Promise.all([
    preloadedMembers ? Promise.resolve(preloadedMembers) : getMemberList(db),
    db
      .prepare('SELECT * FROM availability WHERE week_key = ? ORDER BY username ASC')
      .bind(weekKey)
      .all<RawAvailabilityRow>(),
  ]);

  const members = rawMembers.filter((u) => !isExcludedFromManpower(u));
  const records = availQuery.results
    .map(mapAvailabilityRow)
    .filter((rec) => !isExcludedFromManpower(rec.username));
  const recordByUser = new Map<string, AvailabilityRecord>();
  for (const rec of records) {
    recordByUser.set(rec.username, rec);
  }

  const matrix: AvailabilityMatrixRow[] = members.map((username) => {
    const rec = recordByUser.get(username);
    if (!rec) {
      return {
        username,
        hasSubmitted: false,
        note: '',
        updated_at: '',
        cells: weekDates.map((): AvailabilityMatrixCell => ({ status: 'empty' })),
      };
    }

    const cells: AvailabilityMatrixCell[] = weekDates.map((d): AvailabilityMatrixCell => {
      const entry = rec.schedule[d];
      if (entry?.status === 'ontime') {
        return { status: 'ontime' };
      }
      if (entry?.status === 'late') {
        return { status: 'late', time: entry.time || '' };
      }
      if (entry?.status === 'absent' || rec.absent) {
        return { status: 'absent' };
      }
      return { status: 'empty' };
    });

    return {
      username,
      hasSubmitted: true,
      note: rec.note,
      updated_at: rec.updated_at,
      cells,
    };
  });

  const dateCounts = weekDates.map((_, idx) =>
    matrix.reduce(
      (sum, row) =>
        sum +
        (row.cells[idx].status === 'ontime' || row.cells[idx].status === 'late' ? 1 : 0),
      0
    )
  );

  const byDate = weekDates.map((d) => {
    const attendees: string[] = [];
    for (const rec of records) {
      const entry = rec.schedule[d];
      if (entry?.status === 'ontime') {
        attendees.push(rec.note ? `${rec.username} (${rec.note})` : rec.username);
      } else if (entry?.status === 'late') {
        const timePart = entry.time ? `延後 ${entry.time}` : '延後到達';
        attendees.push(
          rec.note ? `${rec.username} (${timePart} / ${rec.note})` : `${rec.username} (${timePart})`
        );
      }
    }
    return {
      date: d,
      attendeesText: attendees.length > 0 ? attendees.join('、') : '（尚無人登記可出席）',
    };
  });

  return { weekKey, weekLabel, weekDates, members, records, matrix, dateCounts, byDate };
}

function evalSegmentStatus(required: string[], availableSet: Set<string>): string {
  if (required.length === 0) return '⚪ 未設定';
  const missing = required.filter((m) => !availableSet.has(m));
  if (missing.length === 0) return `🟢 全到 (${required.join(', ')})`;
  return `⚪ 缺: ${missing.join(', ')}`;
}

export interface SegmentDistributionResult {
  segmentNames: string[];
  rows: Array<{
    date: string;
    statuses: string[];
  }>;
}

export async function getSegmentDistribution(
  db: D1Database,
  projectId: string,
  weekType: string
): Promise<SegmentDistributionResult> {
  await ensureProjectSegmentsSchema(db);
  const projRow = await db
    .prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId)
    .first<RawProjectRow>();

  if (!projRow) return { segmentNames: [], rows: [] };

  const proj = mapProjectRow(projRow);
  const segmentNames = proj.segments.map((seg, idx) => seg.name || `段落 ${idx + 1}`);
  if (segmentNames.length === 0) {
    return { segmentNames: [], rows: [] };
  }

  const { weekDates, records } = await getAvailabilityForWeek(db, weekType);

  const rows = weekDates.map((d) => {
    const availToday = new Set(
      records.filter((r) => !r.absent && r.days.includes(d)).map((r) => r.username)
    );
    return {
      date: d.slice(5),
      statuses: proj.segments.map((seg) => evalSegmentStatus(seg.members, availToday)),
    };
  });

  return { segmentNames, rows };
}
