// Actions for みんなの勉強ポイント (multi-child).
//
// The app serves several children: every study session, redemption,
// play session, task and settings row belongs to one child (child_id),
// and balances are computed per child. Parents register children
// (addChild / renameChild / deleteChild); each child has their own
// settings row (rates and bonus rules can differ per child), while the
// parent PIN is a single family PIN kept in sync across settings rows.
//
// Flow: study is recorded only by completing a task on the day's list
// (completeDailyTask) or by logging a self-study-room visit in
// 30-minute units (logSelfStudyRoom); both create a pending session
// with points computed from the current rate. A parent approves (or
// rejects) pending sessions; approved points form the balance.
// Redeeming spends balance points on Roblox game minutes. When a
// parent PIN is set, approve / reject / play start / settings changes
// all require it.
//
// Day-type bonus: parents set separate bonus percents for weekdays and
// for Saturdays / Sundays / Japanese national holidays, each with an
// optional completion-time deadline ("HH:MM"). The day type and the
// deadline are judged by the child's completion time (Asia/Tokyo),
// never by the approval time.
//
// Handwriting score: when a proof photo is attached at task
// completion, the app itself scores how neat the writing is (0-100)
// with the vision model, so the judgement never comes from a parent.
// Scoring failure never blocks the completion; the parent can re-run
// it later with scoreHandwriting.
//
// Quiz bonus: parents configure per-subject rules ({subject, minScore,
// bonusPoints}); when the child reports a juku quiz score at task
// completion and it meets a rule for that subject, flat bonus points
// are added. Several rules per subject are allowed; the highest
// threshold met wins.
//
// Play timer: spending happens through play sessions. Points drain in
// real time as play minutes elapse; past the purchased time the session
// auto-extends at a surcharge percent (locked in at start; a separate
// higher rate can apply to sessions started on weekday mornings) until
// the balance runs out. Random on-screen checks during play must be
// tapped within 30 seconds or a penalty is charged. Ending a session
// writes one redemption row with the final charge.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "./schema";

function getDb(ctx: Ctx) {
  return ctx.db<typeof schema>();
}
type Db = ReturnType<typeof getDb>;

const speedTierSchema = z.object({
  thresholdMinutes: z.number().int().min(1).max(240),
  bonusPercent: z.number().int().min(1).max(300),
});

type SpeedTier = z.infer<typeof speedTierSchema>;

function parseTiers(json: string): SpeedTier[] {
  try {
    const parsed: unknown = JSON.parse(json);
    const result = z.array(speedTierSchema).safeParse(parsed);
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

const hensachiRuleSchema = z.object({
  subject: z.string().trim().min(1).max(30),
  minDeviation: z.number().min(0).max(100),
  bonusPoints: z.number().int().min(1).max(100),
});

type HensachiRule = z.infer<typeof hensachiRuleSchema>;

function parseHensachiRules(json: string): HensachiRule[] {
  try {
    const parsed: unknown = JSON.parse(json);
    const result = z.array(hensachiRuleSchema).safeParse(parsed);
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

const quizRuleSchema = z.object({
  subject: z.string().trim().min(1).max(30),
  minScore: z.number().int().min(0).max(100),
  bonusPoints: z.number().int().min(1).max(100),
});

type QuizRule = z.infer<typeof quizRuleSchema>;

function parseQuizRules(json: string): QuizRule[] {
  try {
    const parsed: unknown = JSON.parse(json);
    const result = z.array(quizRuleSchema).safeParse(parsed);
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

const jukuScheduleSchema = z.record(
  z.string().trim().min(1).max(30),
  z.array(z.number().int().min(0).max(6)).max(7),
);

type JukuSchedule = z.infer<typeof jukuScheduleSchema>;

// Default juku weekdays per subject (0=Sunday..6=Saturday):
// 国語 Tue/Thu, 算数 Thu/Sat, 理科 Tue.
const DEFAULT_JUKU_SCHEDULE: JukuSchedule = {
  "国語": [2, 4],
  "算数": [4, 6],
  "理科": [2],
};

function parseJukuSchedule(json: string): JukuSchedule {
  try {
    const parsed: unknown = JSON.parse(json);
    const result = jukuScheduleSchema.safeParse(parsed);
    return result.success ? result.data : { ...DEFAULT_JUKU_SCHEDULE };
  } catch {
    return { ...DEFAULT_JUKU_SCHEDULE };
  }
}

// The subject's next juku day strictly after `fromDate` (the
// registration day itself never counts), or null when the subject has
// no juku weekdays configured.
function nextJukuDate(fromDate: string, weekdays: number[]): string | null {
  if (weekdays.length === 0) return null;
  const set = new Set(weekdays);
  const d = new Date(`${fromDate}T00:00:00`);
  for (let i = 0; i < 7; i++) {
    d.setDate(d.getDate() + 1);
    if (set.has(d.getDay())) return dateKey(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  return null;
}

// Flat bonus for a reported quiz score: among the rules for the subject
// whose threshold the score meets, the highest threshold wins (ties go
// to the larger bonus).
function computeQuizBonus(
  subject: string,
  quizScore: number | null,
  rules: QuizRule[],
): number {
  if (quizScore == null) return 0;
  const best = rules
    .filter((r) => r.subject === subject && quizScore >= r.minScore)
    .sort(
      (a, b) => b.minScore - a.minScore || b.bonusPoints - a.bonusPoints,
    )[0];
  return best ? best.bonusPoints : 0;
}

// Flat bonus for a reported mock-exam deviation （偏差値）: among the
// rules for the subject whose threshold the deviation meets, the
// highest threshold wins (ties go to the larger bonus). No rule
// matched = no bonus (the deviation itself is still recorded).
function computeHensachiBonus(
  subject: string,
  deviation: number | null,
  rules: HensachiRule[],
): number {
  if (deviation == null) return 0;
  const best = rules
    .filter((r) => r.subject === subject && deviation >= r.minDeviation)
    .sort(
      (a, b) =>
        b.minDeviation - a.minDeviation || b.bonusPoints - a.bonusPoints,
    )[0];
  return best ? best.bonusPoints : 0;
}

// --- Japanese day types: weekday vs weekend/holiday -------------------
// The day-type bonus depends on whether the study day is a weekday or a
// Saturday / Sunday / Japanese national holiday. Holidays follow the
// standard rules: fixed days, Happy Mondays, the equinoxes (formula
// valid 1980-2099), citizens' holidays (a weekday sandwiched between
// two holidays), and substitute holidays (a Sunday holiday moves to the
// next non-holiday weekday).

function dateKey(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function nthWeekdayDay(
  year: number,
  month: number,
  weekday: number,
  n: number,
): number {
  const firstDow = new Date(year, month - 1, 1).getDay();
  return 1 + ((weekday - firstDow + 7) % 7) + (n - 1) * 7;
}

const holidayCache = new Map<number, Set<string>>();

function japaneseHolidays(year: number): Set<string> {
  const cached = holidayCache.get(year);
  if (cached) return cached;
  const set = new Set<string>();
  const add = (month: number, day: number) =>
    set.add(dateKey(year, month, day));
  add(1, 1); // 元日
  add(1, nthWeekdayDay(year, 1, 1, 2)); // 成人の日
  add(2, 11); // 建国記念の日
  add(2, 23); // 天皇誕生日
  add(
    3,
    Math.floor(
      20.8431 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4),
    ),
  ); // 春分の日
  add(4, 29); // 昭和の日
  add(5, 3); // 憲法記念日
  add(5, 4); // みどりの日
  add(5, 5); // こどもの日
  add(7, nthWeekdayDay(year, 7, 1, 3)); // 海の日
  add(8, 11); // 山の日
  add(9, nthWeekdayDay(year, 9, 1, 3)); // 敬老の日
  add(
    9,
    Math.floor(
      23.2488 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4),
    ),
  ); // 秋分の日
  add(10, nthWeekdayDay(year, 10, 1, 2)); // スポーツの日
  add(11, 3); // 文化の日
  add(11, 23); // 勤労感謝の日
  // 国民の休日: a weekday sandwiched between two holidays.
  for (let m = 1; m <= 12; m++) {
    const daysInMonth = new Date(year, m, 0).getDate();
    for (let d = 2; d < daysInMonth; d++) {
      const key = dateKey(year, m, d);
      if (set.has(key)) continue;
      const dow = new Date(year, m - 1, d).getDay();
      if (dow === 0 || dow === 6) continue;
      if (set.has(dateKey(year, m, d - 1)) && set.has(dateKey(year, m, d + 1))) {
        set.add(key);
      }
    }
  }
  // 振替休日: a holiday on Sunday moves to the next non-holiday weekday.
  for (const key of [...set]) {
    const dt = new Date(`${key}T00:00:00`);
    if (dt.getDay() !== 0) continue;
    const next = new Date(dt);
    for (;;) {
      next.setDate(next.getDate() + 1);
      const nk = dateKey(
        next.getFullYear(),
        next.getMonth() + 1,
        next.getDate(),
      );
      if (!set.has(nk) && next.getDay() !== 0 && next.getDay() !== 6) {
        set.add(nk);
        break;
      }
    }
  }
  holidayCache.set(year, set);
  return set;
}

type DayType = "weekday" | "weekend";

// Subject priority order used to sort task lists: 国語 first, then
// 算数・理科・宿題・その他. Unknown subjects sort last.
const SUBJECT_ORDER = ["国語", "算数", "理科", "宿題", "その他"];

function subjectRank(subject: string): number {
  const i = SUBJECT_ORDER.indexOf(subject);
  return i === -1 ? SUBJECT_ORDER.length : i;
}

function bySubjectThenId(
  a: { subject: string; id: number },
  b: { subject: string; id: number },
): number {
  const d = subjectRank(a.subject) - subjectRank(b.subject);
  return d !== 0 ? d : a.id - b.id;
}

function dayTypeOf(localDate: string): DayType {
  const d = new Date(`${localDate}T00:00:00`);
  const dow = d.getDay();
  if (dow === 0 || dow === 6) return "weekend";
  return japaneseHolidays(d.getFullYear()).has(localDate)
    ? "weekend"
    : "weekday";
}

// The Asia/Tokyo calendar date and time-of-day ("HH:MM") of an
// instant. Study is judged by when the child completed it, and the
// family lives in Japan, so completion times are read in Asia/Tokyo
// regardless of the server's own timezone.
function jstCompletionParts(instant: Date): { date: string; hhmm: string } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const get = (type: string) =>
    parts.find((p) => p.type === type)?.value ?? "00";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    hhmm: `${get("hour")}:${get("minute")}`,
  };
}

// Time-based points for a self-study-room visit: base points from
// minutes, plus the day-type bonus (the percent set for the
// completion day's type, weekday vs weekend/holiday, applied to the
// base). When the parent set a deadline ("HH:MM") for that day type,
// the bonus applies only if the visit was logged by that time of day.
// Both the day type and the deadline are judged by the completion
// time, never by the later approval time. Task completions do NOT use
// this: they earn no time-based points, only the completion bonuses
// (per-subject / all-day) evaluated at approval, plus any quiz bonus.
// Returns the base, total and the bonus part separately.
function computePoints(
  minutes: number,
  minutesPerPoint: number,
  dayType: DayType,
  weekdayBonusPercent: number,
  weekendBonusPercent: number,
  deadline: string | null,
  completionHhmm: string | null,
): { base: number; points: number; dayBonusPoints: number } {
  const base = Math.floor(minutes / minutesPerPoint);
  let percent =
    dayType === "weekend" ? weekendBonusPercent : weekdayBonusPercent;
  if (
    deadline != null &&
    completionHhmm != null &&
    completionHhmm > deadline
  ) {
    percent = 0;
  }
  const dayBonusPoints =
    percent > 0 && base > 0 ? Math.floor((base * percent) / 100) : 0;
  return { base, points: base + dayBonusPoints, dayBonusPoints };
}

// The family parent PIN: stored on every settings row and kept in
// sync by setPin, so any row answers it. Null when no PIN is set.
async function familyPin(db: Db): Promise<string | null> {
  const rows = await db
    .select({ parentPin: schema.settings.parentPin })
    .from(schema.settings)
    .limit(1);
  return rows[0]?.parentPin ?? null;
}

// Loads one child's settings row, creating it with defaults (and the
// current family PIN) when the child does not have one yet.
async function loadSettings(db: Db, childId: number) {
  const rows = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.childId, childId))
    .limit(1);
  const row = rows[0];
  if (row) return row;
  const inserted = await db
    .insert(schema.settings)
    .values({
      childId,
      studyMinutesPerPoint: 10,
      pointsPerGameMinute: 1,
      parentPin: await familyPin(db),
      weekdayBonusPercent: 0,
      weekendBonusPercent: 0,
      weekdayBonusDeadline: null,
      weekendBonusDeadline: null,
      speedBonusTiers: "[]",
      neatThreshold: 70,
      quizBonusRules: "[]",
      hensachiBonusRules: "[]",
      extensionSurchargePercent: 20,
      weekdayMorningExtensionSurchargePercent: null,
      morningStartHour: 5,
      morningEndHour: 9,
      jukuSchedule: JSON.stringify(DEFAULT_JUKU_SCHEDULE),
    })
    .returning();
  const created = inserted[0];
  if (!created) throw new Error("設定の初期化に失敗しました");
  return created;
}

// Throws when the child id does not belong to a registered child.
async function requireChild(db: Db, childId: number) {
  const rows = await db
    .select({ id: schema.children.id })
    .from(schema.children)
    .where(eq(schema.children.id, childId))
    .limit(1);
  if (!rows[0]) throw new Error("子どもが見つかりません");
}

function checkPin(storedPin: string | null, givenPin: string | undefined) {
  if (storedPin == null) return;
  if (givenPin !== storedPin) {
    throw new Error("PINが違います。保護者に確認してください。");
  }
}

type PlaySessionRow = typeof schema.playSessions.$inferSelect;

function playElapsedMinutes(session: PlaySessionRow, now: Date): number {
  return Math.max(
    0,
    Math.floor((now.getTime() - session.startedAt.getTime()) / 60000),
  );
}

// What a play session has charged so far: elapsed minutes at the normal
// rate up to the purchased time, auto-extension minutes past it at the
// rate plus the session's surcharge, plus the premium part of manual
// additions and any missed-check penalties.
function playSpentSoFar(
  session: PlaySessionRow,
  pointsPerGameMinute: number,
  now: Date,
): number {
  const elapsed = playElapsedMinutes(session, now);
  const purchased = session.initialMinutes + session.addedMinutes;
  const baseMinutes = Math.min(elapsed, purchased);
  const overtime = Math.max(0, elapsed - purchased);
  const overtimeCost = Math.floor(
    (overtime * pointsPerGameMinute * (100 + session.surchargePercent)) / 100,
  );
  const premium =
    session.addedCost - session.addedMinutes * pointsPerGameMinute;
  return (
    baseMinutes * pointsPerGameMinute +
    overtimeCost +
    premium +
    session.penaltyPoints
  );
}

async function computeBalance(db: Db, childId: number): Promise<number> {
  const earned = await db
    .select({ total: sql<number>`coalesce(sum(${schema.studySessions.points}), 0)` })
    .from(schema.studySessions)
    .where(
      and(
        eq(schema.studySessions.status, "approved"),
        eq(schema.studySessions.childId, childId),
      ),
    );
  const spent = await db
    .select({ total: sql<number>`coalesce(sum(${schema.redemptions.pointsSpent}), 0)` })
    .from(schema.redemptions)
    .where(eq(schema.redemptions.childId, childId));
  const s = await loadSettings(db, childId);
  const active = await db
    .select()
    .from(schema.playSessions)
    .where(
      and(
        eq(schema.playSessions.status, "active"),
        eq(schema.playSessions.childId, childId),
      ),
    );
  const grants = await db
    .select({ total: sql<number>`coalesce(sum(${schema.bonusGrants.points}), 0)` })
    .from(schema.bonusGrants)
    .where(eq(schema.bonusGrants.childId, childId));
  const now = new Date();
  const playSpent = active.reduce(
    (sum, p) => sum + playSpentSoFar(p, s.pointsPerGameMinute, now),
    0,
  );
  return (
    (earned[0]?.total ?? 0) +
    (grants[0]?.total ?? 0) -
    (spent[0]?.total ?? 0) -
    playSpent
  );
}

// True when the day has at least one (approved-pick) task and every
// task is done with its linked study session approved. With `subject`,
// only that subject's tasks are considered. Pending-approval picks do
// not count: the day is not "finished" while a pick is undecided.
async function dayTasksAllApproved(
  db: Db,
  childId: number,
  localDate: string,
  subject?: string,
): Promise<boolean> {
  const rows = await db
    .select()
    .from(schema.dailyTasks)
    .where(
      and(
        eq(schema.dailyTasks.childId, childId),
        eq(schema.dailyTasks.localDate, localDate),
        eq(schema.dailyTasks.approvalStatus, "approved"),
        ...(subject ? [eq(schema.dailyTasks.subject, subject)] : []),
      ),
    );
  if (rows.length === 0) return false;
  for (const t of rows) {
    if (t.status !== "done" || t.sessionId == null) return false;
    const linked = await db
      .select({ status: schema.studySessions.status })
      .from(schema.studySessions)
      .where(eq(schema.studySessions.id, t.sessionId))
      .limit(1);
    if (linked[0]?.status !== "approved") return false;
  }
  return true;
}

// Completion bonuses, evaluated right after a study session is
// approved: the per-subject bonus for the session's day/subject when
// that subject's tasks are all finished and approved, the handwriting
// bonus granted at the same moment (the average handwriting score of
// the day's approved sessions in that subject, divided by 10 and
// rounded, as points), and the all-day bonus (credited to the next
// day) when the whole day's tasks are. Each grant is written at most
// once; a 0-point setting turns the flat bonuses off, and the
// handwriting bonus needs at least one scored session that day.
async function grantCompletionBonuses(
  db: Db,
  childId: number,
  localDate: string,
  subject: string,
): Promise<void> {
  const s = await loadSettings(db, childId);
  const existing = await db
    .select()
    .from(schema.bonusGrants)
    .where(eq(schema.bonusGrants.childId, childId));
  const hasGrant = (
    date: string,
    kind: "subject" | "all_day" | "handwriting",
    subj: string | null,
  ) =>
    existing.some(
      (g) => g.localDate === date && g.kind === kind && g.subject === subj,
    );
  const subjectDone = await dayTasksAllApproved(db, childId, localDate, subject);
  if (
    s.subjectCompleteBonusPoints > 0 &&
    !hasGrant(localDate, "subject", subject) &&
    subjectDone
  ) {
    await db.insert(schema.bonusGrants).values({
      childId,
      localDate,
      kind: "subject",
      subject,
      points: s.subjectCompleteBonusPoints,
    });
  }
  if (subjectDone && !hasGrant(localDate, "handwriting", subject)) {
    const scored = await db
      .select({ score: schema.studySessions.handwritingScore })
      .from(schema.studySessions)
      .where(
        and(
          eq(schema.studySessions.childId, childId),
          eq(schema.studySessions.localDate, localDate),
          eq(schema.studySessions.subject, subject),
          eq(schema.studySessions.status, "approved"),
        ),
      );
    const scores = scored
      .map((r) => r.score)
      .filter((v): v is number => v != null);
    if (scores.length > 0) {
      const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
      const points = Math.round(avg / 10);
      if (points > 0) {
        await db.insert(schema.bonusGrants).values({
          childId,
          localDate,
          kind: "handwriting",
          subject,
          points,
          handwritingAvg: Math.round(avg * 10) / 10,
        });
      }
    }
  }
  if (s.allCompleteBonusPoints > 0) {
    const d = new Date(`${localDate}T00:00:00`);
    d.setDate(d.getDate() + 1);
    const nextDay = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    if (
      !hasGrant(nextDay, "all_day", null) &&
      (await dayTasksAllApproved(db, childId, localDate))
    ) {
      await db.insert(schema.bonusGrants).values({
        childId,
        localDate: nextDay,
        kind: "all_day",
        subject: null,
        points: s.allCompleteBonusPoints,
      });
    }
  }
}

const handwritingResultSchema = z.object({
  score: z.number().int().min(0).max(100),
  comment: z.string().min(1).max(120),
});

// Asks the vision model to score the neatness of the handwriting in a
// proof photo. Returns null on any failure so logging never breaks.
async function scoreHandwriting(
  ctx: Ctx,
  image: { dataBase64: string; mimeType: "image/jpeg" | "image/png" },
  subject: string,
): Promise<{ score: number; comment: string } | null> {
  try {
    const result = await ctx.inference.complete(
      [
        "あなたは小学生の勉強を見守る、やさしい採点係です。",
        `これは小学生が「${subject}」の勉強を終えたノートやドリルの写真です。`,
        "写真に写っている手書き文字の「丁寧さ・整い具合」だけを、0〜100点で採点してください。",
        "採点の観点: 文字の形が整っているか、大きさがそろっているか、まっすぐ書けているか、はみ出しや極端な乱れがないか、読み取りやすいか。",
        "答えの正しさや勉強の内容は採点に入れないでください。写真がぼやけて文字が読めない場合は低めの点数にしてください。",
        "commentには、子ども向けに、ひらがな多めのやさしい日本語で、良かった点と次に気をつける点を短く書いてください（60文字以内）。",
      ].join("\n"),
      {
        schema: handwritingResultSchema,
        images: [{ dataBase64: image.dataBase64, mimeType: image.mimeType }],
        timeout_secs: 60,
      },
    );
    return {
      score: Math.max(0, Math.min(100, Math.round(result.score))),
      comment: result.comment,
    };
  } catch {
    return null;
  }
}

type DailyTaskRow = typeof schema.dailyTasks.$inferSelect;

// Puts a copy of a finished day-list item on the next day's list
// ("翌日あり"): same title, subject, section/range/round, minutes and
// deadline, starting approved (the copy exists only because the child
// asked for it at completion time — legacy — or a parent chose it at
// approval time). Skips the copy when the next day already has an
// item with the same title and subject, so it cannot duplicate.
async function copyTaskToNextDay(db: Db, task: DailyTaskRow): Promise<void> {
  const d = new Date(`${task.localDate}T00:00:00`);
  d.setDate(d.getDate() + 1);
  const tomorrow = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const existing = await db
    .select({ id: schema.dailyTasks.id })
    .from(schema.dailyTasks)
    .where(
      and(
        eq(schema.dailyTasks.childId, task.childId),
        eq(schema.dailyTasks.localDate, tomorrow),
        eq(schema.dailyTasks.title, task.title),
        eq(schema.dailyTasks.subject, task.subject),
      ),
    )
    .limit(1);
  if (existing[0]) return;
  await db.insert(schema.dailyTasks).values({
    childId: task.childId,
    localDate: tomorrow,
    title: task.title,
    subject: task.subject,
    unitName: task.unitName,
    rangeFrom: task.rangeFrom,
    rangeTo: task.rangeTo,
    roundNumber: task.roundNumber,
    minutes: task.minutes,
    status: "open",
    approvalStatus: "approved",
    isAuto: 0,
    poolId: task.poolId,
    dueDate: task.dueDate,
    sessionId: null,
  });
}

const sessionShape = z.object({
  id: z.number(),
  subject: z.string(),
  unit_name: z.string().nullable(),
  range_from: z.number().nullable(),
  range_to: z.number().nullable(),
  round_number: z.number().nullable(),
  minutes: z.number(),
  points: z.number(),
  bonus_points: z.number(),
  day_bonus_points: z.number(),
  day_type: z.enum(["weekday", "weekend"]),
  quiz_score: z.number().nullable(),
  quiz_bonus_points: z.number(),
  hensachi: z.number().nullable(),
  hensachi_bonus_points: z.number(),
  hensachi_report_url: z.string().nullable(),
  target_minutes: z.number().nullable(),
  // True when the session came from a day-list task (so a parent can
  // choose at approval time to put the same task on tomorrow's list);
  // false for self-study-room visits.
  from_task: z.boolean(),
  // Title of the day-list task the session came from (null for
  // self-study-room visits and other task-less logs). When the title
  // is a free-text comment (not the auto-generated subject/section
  // name), the parent's approval card shows it as the task's comment.
  task_title: z.string().nullable(),
  status: z.enum(["pending", "approved"]),
  local_date: z.string(),
  created_at: z.string(),
  proof_photo_url: z.string().nullable(),
  handwriting_score: z.number().nullable(),
  handwriting_comment: z.string().nullable(),
  problems: z.array(
    z.object({
      label: z.string(),
      attempts: z.number(),
      outcome: z.enum(["done", "carry", "unsolved"]),
    }),
  ),
});

const redemptionShape = z.object({
  id: z.number(),
  game_minutes: z.number(),
  points_spent: z.number(),
  created_at: z.string(),
});

const calendarDayShape = z.object({
  date: z.string(),
  earned_points: z.number(),
  study_minutes: z.number(),
  spent_points: z.number(),
  game_minutes: z.number(),
});

const playSessionShape = z.object({
  id: z.number(),
  started_at: z.string(),
  initial_minutes: z.number(),
  added_minutes: z.number(),
  added_cost: z.number(),
  penalty_points: z.number(),
  surcharge_percent: z.number(),
  spent_so_far: z.number(),
});

const taskShape = z.object({
  id: z.number(),
  title: z.string(),
  subject: z.string(),
  unit_name: z.string().nullable(),
  range_from: z.number().nullable(),
  range_to: z.number().nullable(),
  round_number: z.number().nullable(),
  minutes: z.number(),
  status: z.enum(["open", "done"]),
  approval_status: z.enum(["pending", "approved"]),
  is_auto: z.boolean(),
  pool_id: z.number().nullable(),
  due_date: z.string().nullable(),
  session_status: z.enum(["pending", "approved"]).nullable(),
});

const bonusGrantShape = z.object({
  id: z.number(),
  local_date: z.string(),
  kind: z.enum(["subject", "all_day", "handwriting"]),
  subject: z.string().nullable(),
  points: z.number(),
  handwriting_avg: z.number().nullable(),
  created_at: z.string(),
});

const poolTaskShape = z.object({
  id: z.number(),
  title: z.string(),
  subject: z.string(),
  unit_name: z.string().nullable(),
  range_from: z.number().nullable(),
  range_to: z.number().nullable(),
  round_number: z.number().nullable(),
  due_date: z.string().nullable(),
});

const stateResponse = z.object({
  balance: z.number(),
  pendingCount: z.number(),
  pendingPoints: z.number(),
  todayStudyMinutes: z.number(),
  todayGameMinutes: z.number(),
  streakDays: z.number(),
  studyMinutesPerPoint: z.number(),
  pointsPerGameMinute: z.number(),
  weekdayBonusPercent: z.number(),
  weekendBonusPercent: z.number(),
  weekdayBonusDeadline: z.string().nullable(),
  weekendBonusDeadline: z.string().nullable(),
  subjectCompleteBonusPoints: z.number(),
  allCompleteBonusPoints: z.number(),
  jukuSchedule: jukuScheduleSchema,
  bonusGrants: z.array(bonusGrantShape),
  speedBonusTiers: z.array(speedTierSchema),
  todayDayType: z.enum(["weekday", "weekend"]),
  extensionSurchargePercent: z.number(),
  weekdayMorningExtensionSurchargePercent: z.number().nullable(),
  morningStartHour: z.number(),
  morningEndHour: z.number(),
  activePlay: playSessionShape.nullable(),
  neatThreshold: z.number(),
  quizBonusRules: z.array(quizRuleSchema),
  hensachiBonusRules: z.array(hensachiRuleSchema),
  hasPin: z.boolean(),
  sessions: z.array(sessionShape),
  redemptions: z.array(redemptionShape),
  calendar: z.array(calendarDayShape),
  todayTasks: z.array(taskShape),
  taskPool: z.array(poolTaskShape),
});

// The local calendar day a redemption belongs to: the client-supplied
// local date when present, else the created-at day (older rows).
function redemptionDayKey(r: {
  localDate: string | null;
  createdAt: Date;
}): string {
  if (r.localDate) return r.localDate;
  const d = r.createdAt;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

type StateResponse = z.infer<typeof stateResponse>;

const childThemeColorShape = z.enum([
  "pink",
  "blue",
  "green",
  "yellow",
  "purple",
]);

const childCharacterShape = z.enum(["kirby", "noa"]);

// The four candidate designs for the ノア mascot: "a" ゆめかわ制服,
// "b" まほう少女, "c" おひめさま, "d" 星空パジャマ.
const noaVariantShape = z.enum(["a", "b", "c", "d"]);

const childSummaryShape = z.object({
  id: z.number(),
  name: z.string(),
  balance: z.number(),
  pending_count: z.number(),
  today_study_minutes: z.number(),
  points_per_game_minute: z.number(),
  theme_color: childThemeColorShape,
  character: childCharacterShape,
  noa_variant: noaVariantShape,
});

type ChildSummary = z.infer<typeof childSummaryShape>;

// --- Data export (migration to the new system) -------------------------
// exportData builds the whole database as one JSON document in the
// migration target's shape: table names as top-level keys, rows as
// arrays, and string keys instead of numeric ids. Children get child-<id> keys; pool rows are pool-<id>;
// day-list items are task-<id>. The point ledger is derived from the
// rows that move points — study sessions, completion-bonus grants and
// redemptions — numbered led-<n> in time order, cross-referenced both
// ways (the ledger's ref_key points at the record, the record's
// ledger_key points back). The parent PIN is never included.

const CHILD_KEY_BY_NAME: Record<string, string> = {};

// An instant as an ISO string in Asia/Tokyo with the +09:00 offset,
// e.g. 2026-11-28T16:00:00+09:00.
function jstIso(instant: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const get = (type: string) =>
    parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}+09:00`;
}

// The section detail of a task/session as one string ("p.10〜15",
// "第3回", "10〜15"), or null when it carries no range/round.
function rangeDetail(r: {
  unitName: string | null;
  rangeFrom: number | null;
  rangeTo: number | null;
  roundNumber: number | null;
}): string | null {
  if (r.roundNumber != null) return `第${r.roundNumber}回`;
  if (r.rangeFrom != null || r.rangeTo != null) {
    const from = r.rangeFrom != null ? String(r.rangeFrom) : "";
    const to = r.rangeTo != null ? String(r.rangeTo) : "";
    return r.unitName === "テキスト" ? `p.${from}〜${to}` : `${from}〜${to}`;
  }
  return null;
}

const exportResponse = z.object({
  filename: z.string(),
  json: z.string(),
  counts: z.record(z.string(), z.number()),
});

type ExportResponse = z.infer<typeof exportResponse>;

export const Actions = {
  listChildren: defineAction({
    description:
      "Lists the registered children with each child's current point balance, pending-approval count, today's approved study minutes, and game-minute rate, so the UI can switch between children and the widget can show everyone at a glance.",
    request: z.object({
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }),
    response: z.object({ children: z.array(childSummaryShape) }),
    async handler(ctx, args): Promise<{ children: ChildSummary[] }> {
      const db = ctx.db<typeof schema>();
      const childRows = await db
        .select()
        .from(schema.children)
        .orderBy(asc(schema.children.id));
      const children: ChildSummary[] = [];
      for (const child of childRows) {
        const s = await loadSettings(db, child.id);
        const balance = await computeBalance(db, child.id);
        const pendingRows = await db
          .select({ n: sql<number>`count(*)` })
          .from(schema.studySessions)
          .where(
            and(
              eq(schema.studySessions.childId, child.id),
              eq(schema.studySessions.status, "pending"),
            ),
          );
        const todayRows = await db
          .select({
            total: sql<number>`coalesce(sum(${schema.studySessions.minutes}), 0)`,
          })
          .from(schema.studySessions)
          .where(
            and(
              eq(schema.studySessions.childId, child.id),
              eq(schema.studySessions.status, "approved"),
              eq(schema.studySessions.localDate, args.today),
            ),
          );
        children.push({
          id: child.id,
          name: child.name,
          balance,
          pending_count: pendingRows[0]?.n ?? 0,
          today_study_minutes: todayRows[0]?.total ?? 0,
          points_per_game_minute: s.pointsPerGameMinute,
          theme_color: child.themeColor,
          character: child.character,
          noa_variant: child.noaVariant,
        });
      }
      return { children };
    },
  }),

  addChild: defineAction({
    description:
      "Parent action: registers a new child with their own points, tasks and settings (default rates; the family PIN applies). At most 2 children can be registered. The second child starts with the light-blue background theme. Requires the parent PIN when one is set.",
    request: z.object({
      name: z.string().trim().min(1).max(20),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      const existing = await db
        .select({ id: schema.children.id })
        .from(schema.children);
      if (existing.length >= 2) {
        throw new Error("子どもは2人までです");
      }
      const result = await db
        .insert(schema.children)
        .values({
          name: args.name,
          themeColor: existing.length === 1 ? "blue" : "pink",
        })
        .returning({ id: schema.children.id });
      const inserted = result[0];
      if (!inserted) throw new Error("子どもを登録できませんでした");
      await loadSettings(db, inserted.id);
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  renameChild: defineAction({
    description:
      "Parent action: renames a registered child. Requires the parent PIN when one is set.",
    request: z.object({
      id: z.number().int().positive(),
      name: z.string().trim().min(1).max(20),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      await requireChild(db, args.id);
      await db
        .update(schema.children)
        .set({ name: args.name })
        .where(eq(schema.children.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setChildColor: defineAction({
    description:
      "Parent action: changes one child's background theme color (pink / blue / green / yellow / purple); the app re-tints to the displayed child's color. Requires the parent PIN when one is set.",
    request: z.object({
      id: z.number().int().positive(),
      color: childThemeColorShape,
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      await requireChild(db, args.id);
      await db
        .update(schema.children)
        .set({ themeColor: args.color })
        .where(eq(schema.children.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setChildCharacter: defineAction({
    description:
      "Parent action: changes one child's mascot character (\"kirby\" = the round pink mascot, \"noa\" = カラピチのノア, a pink twin-tail girl mascot whose palette takes over the app while that child is displayed). Requires the parent PIN when one is set.",
    request: z.object({
      id: z.number().int().positive(),
      character: childCharacterShape,
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      await requireChild(db, args.id);
      await db
        .update(schema.children)
        .set({ character: args.character })
        .where(eq(schema.children.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteChild: defineAction({
    description:
      "Parent action: deletes a child and all of their data (study records, redemptions, play sessions, tasks, task pool, long tasks, problem records, completion bonus grants and settings). The last remaining child cannot be deleted. Requires the parent PIN when one is set.",
    request: z.object({
      id: z.number().int().positive(),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      await requireChild(db, args.id);
      const all = await db.select({ id: schema.children.id }).from(schema.children);
      if (all.length <= 1) {
        throw new Error("最後の1人は削除できません");
      }
      await db
        .delete(schema.problemRecords)
        .where(eq(schema.problemRecords.childId, args.id));
      await db
        .delete(schema.studySessions)
        .where(eq(schema.studySessions.childId, args.id));
      await db
        .delete(schema.redemptions)
        .where(eq(schema.redemptions.childId, args.id));
      await db
        .delete(schema.playSessions)
        .where(eq(schema.playSessions.childId, args.id));
      await db
        .delete(schema.dailyTasks)
        .where(eq(schema.dailyTasks.childId, args.id));
      await db
        .delete(schema.taskPool)
        .where(eq(schema.taskPool.childId, args.id));
      await db
        .delete(schema.bonusGrants)
        .where(eq(schema.bonusGrants.childId, args.id));
      await db
        .delete(schema.settings)
        .where(eq(schema.settings.childId, args.id));
      await db
        .delete(schema.children)
        .where(eq(schema.children.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getState: defineAction({
    description:
      "Returns one child's full state: point balance, pending approvals, today's study/game minutes, streak, exchange rates, weekday and weekend/holiday bonus percents, today's day type, play-extension surcharge settings, the active play session (if any), per-subject quiz-bonus rules, recent history, and per-day earn/spend totals for the calendar.",
    request: z.object({
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      childId: z.number().int().positive(),
    }),
    response: stateResponse,
    async handler(ctx, args): Promise<StateResponse> {
      const db = ctx.db<typeof schema>();
      await requireChild(db, args.childId);
      const s = await loadSettings(db, args.childId);
      const balance = await computeBalance(db, args.childId);

      const sessionRows = await db
        .select()
        .from(schema.studySessions)
        .where(eq(schema.studySessions.childId, args.childId))
        .orderBy(desc(schema.studySessions.id))
        .limit(60);
      const redemptionRows = await db
        .select()
        .from(schema.redemptions)
        .where(eq(schema.redemptions.childId, args.childId))
        .orderBy(desc(schema.redemptions.id))
        .limit(30);
      const activePlayRows = await db
        .select()
        .from(schema.playSessions)
        .where(
          and(
            eq(schema.playSessions.status, "active"),
            eq(schema.playSessions.childId, args.childId),
          ),
        )
        .orderBy(desc(schema.playSessions.id))
        .limit(1);
      const activePlayRow = activePlayRows[0] ?? null;
      const now = new Date();

      const pending = sessionRows.filter((r) => r.status === "pending");
      const todayStudyMinutes = sessionRows
        .filter((r) => r.status === "approved" && r.localDate === args.today)
        .reduce((sum, r) => sum + r.minutes, 0);
      const todayGameMinutes =
        redemptionRows
          .filter((r) => redemptionDayKey(r) === args.today)
          .reduce((sum, r) => sum + r.gameMinutes, 0) +
        (activePlayRow && activePlayRow.localDate === args.today
          ? playElapsedMinutes(activePlayRow, now)
          : 0);

      // Calendar: per-day earned (approved sessions) and spent
      // (redemptions) totals across the whole history.
      const earnRows = await db
        .select({
          day: schema.studySessions.localDate,
          pts: sql<number>`coalesce(sum(${schema.studySessions.points}), 0)`,
          mins: sql<number>`coalesce(sum(${schema.studySessions.minutes}), 0)`,
        })
        .from(schema.studySessions)
        .where(
          and(
            eq(schema.studySessions.status, "approved"),
            eq(schema.studySessions.childId, args.childId),
          ),
        )
        .groupBy(schema.studySessions.localDate);
      const allRedemptions = await db
        .select()
        .from(schema.redemptions)
        .where(eq(schema.redemptions.childId, args.childId));
      const calMap = new Map<
        string,
        {
          date: string;
          earned_points: number;
          study_minutes: number;
          spent_points: number;
          game_minutes: number;
        }
      >();
      const calEntry = (date: string) => {
        let e = calMap.get(date);
        if (!e) {
          e = {
            date,
            earned_points: 0,
            study_minutes: 0,
            spent_points: 0,
            game_minutes: 0,
          };
          calMap.set(date, e);
        }
        return e;
      };
      for (const r of earnRows) {
        const e = calEntry(r.day);
        e.earned_points += r.pts;
        e.study_minutes += r.mins;
      }
      // Completion bonuses count as earned points on their grant day.
      const grantRows = await db
        .select()
        .from(schema.bonusGrants)
        .where(eq(schema.bonusGrants.childId, args.childId))
        .orderBy(asc(schema.bonusGrants.id));
      for (const g of grantRows) {
        calEntry(g.localDate).earned_points += g.points;
      }
      for (const r of allRedemptions) {
        const e = calEntry(redemptionDayKey(r));
        e.spent_points += r.pointsSpent;
        e.game_minutes += r.gameMinutes;
      }
      const calendar = [...calMap.values()].sort((a, b) =>
        a.date < b.date ? -1 : 1,
      );

      // Today's task list, with the linked sessions' approval status.
      const taskRows = await db
        .select()
        .from(schema.dailyTasks)
        .where(
          and(
            eq(schema.dailyTasks.localDate, args.today),
            eq(schema.dailyTasks.childId, args.childId),
          ),
        )
        .orderBy(asc(schema.dailyTasks.id));
      const todayTasks = await Promise.all(
        taskRows.map(async (t) => {
          let sessionStatus: "pending" | "approved" | null = null;
          if (t.sessionId != null) {
            const linked = await db
              .select({ status: schema.studySessions.status })
              .from(schema.studySessions)
              .where(eq(schema.studySessions.id, t.sessionId))
              .limit(1);
            sessionStatus = linked[0]?.status ?? null;
          }
          return {
            id: t.id,
            title: t.title,
            subject: t.subject,
            unit_name: t.unitName,
            range_from: t.rangeFrom,
            range_to: t.rangeTo,
            round_number: t.roundNumber,
            minutes: t.minutes,
            status: t.status,
            approval_status: t.approvalStatus,
            is_auto: t.isAuto === 1,
            pool_id: t.poolId,
            due_date: t.dueDate,
            session_status: sessionStatus,
          };
        }),
      );
      // The day's list always reads in subject priority order
      // （国語・算数・理科・宿題・その他）, then by registration order.
      todayTasks.sort(bySubjectThenId);

      // Streak: consecutive local days with at least one approved session,
      // counting back from today (or yesterday if today has none yet).
      const dayRows = await db
        .select({ day: schema.studySessions.localDate })
        .from(schema.studySessions)
        .where(
          and(
            eq(schema.studySessions.status, "approved"),
            eq(schema.studySessions.childId, args.childId),
          ),
        )
        .groupBy(schema.studySessions.localDate)
        .orderBy(asc(schema.studySessions.localDate));
      const days = new Set(dayRows.map((r) => r.day));
      const cursor = new Date(`${args.today}T00:00:00`);
      const keyOf = (d: Date) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      if (!days.has(keyOf(cursor))) cursor.setDate(cursor.getDate() - 1);
      let streakDays = 0;
      while (days.has(keyOf(cursor))) {
        streakDays += 1;
        cursor.setDate(cursor.getDate() - 1);
      }

      const sessionIds = sessionRows.map((r) => r.id);
      const problemRows =
        sessionIds.length > 0
          ? await db
              .select()
              .from(schema.problemRecords)
              .where(inArray(schema.problemRecords.sessionId, sessionIds))
              .orderBy(asc(schema.problemRecords.id))
          : [];
      const problemsBySession = new Map<
        number,
        { label: string; attempts: number; outcome: "done" | "carry" | "unsolved" }[]
      >();
      for (const p of problemRows) {
        const list = problemsBySession.get(p.sessionId) ?? [];
        list.push({ label: p.label, attempts: p.attempts, outcome: p.outcome });
        problemsBySession.set(p.sessionId, list);
      }
      const poolRows = await db
        .select()
        .from(schema.taskPool)
        .where(eq(schema.taskPool.childId, args.childId))
        .orderBy(asc(schema.taskPool.id));

      // Which sessions came from a day-list task (any day, not just
      // today): the parent approval card offers "put the same task on
      // tomorrow's list" only for those.
      const linkedTaskRows = await db
        .select({
          sessionId: schema.dailyTasks.sessionId,
          title: schema.dailyTasks.title,
        })
        .from(schema.dailyTasks)
        .where(eq(schema.dailyTasks.childId, args.childId));
      const taskSessionIds = new Set(
        linkedTaskRows
          .map((r) => r.sessionId)
          .filter((v): v is number => v != null),
      );
      const taskTitleBySessionId = new Map<number, string>();
      for (const r of linkedTaskRows) {
        if (r.sessionId != null) taskTitleBySessionId.set(r.sessionId, r.title);
      }

      return {
        balance,
        pendingCount: pending.length,
        pendingPoints: pending.reduce((sum, r) => sum + r.points, 0),
        todayStudyMinutes,
        todayGameMinutes,
        streakDays,
        studyMinutesPerPoint: s.studyMinutesPerPoint,
        pointsPerGameMinute: s.pointsPerGameMinute,
        weekdayBonusPercent: s.weekdayBonusPercent,
        weekendBonusPercent: s.weekendBonusPercent,
        weekdayBonusDeadline: s.weekdayBonusDeadline,
        weekendBonusDeadline: s.weekendBonusDeadline,
        subjectCompleteBonusPoints: s.subjectCompleteBonusPoints,
        allCompleteBonusPoints: s.allCompleteBonusPoints,
        jukuSchedule: parseJukuSchedule(s.jukuSchedule),
        bonusGrants: grantRows.map((g) => ({
          id: g.id,
          local_date: g.localDate,
          kind: g.kind,
          subject: g.subject,
          points: g.points,
          handwriting_avg: g.handwritingAvg,
          created_at: g.createdAt.toISOString(),
        })),
        speedBonusTiers: parseTiers(s.speedBonusTiers),
        todayDayType: dayTypeOf(args.today),
        extensionSurchargePercent: s.extensionSurchargePercent,
        weekdayMorningExtensionSurchargePercent:
          s.weekdayMorningExtensionSurchargePercent,
        morningStartHour: s.morningStartHour,
        morningEndHour: s.morningEndHour,
        activePlay: activePlayRow
          ? {
              id: activePlayRow.id,
              started_at: activePlayRow.startedAt.toISOString(),
              initial_minutes: activePlayRow.initialMinutes,
              added_minutes: activePlayRow.addedMinutes,
              added_cost: activePlayRow.addedCost,
              penalty_points: activePlayRow.penaltyPoints,
              surcharge_percent: activePlayRow.surchargePercent,
              spent_so_far: playSpentSoFar(
                activePlayRow,
                s.pointsPerGameMinute,
                now,
              ),
            }
          : null,
        neatThreshold: s.neatThreshold,
        quizBonusRules: parseQuizRules(s.quizBonusRules),
        hensachiBonusRules: parseHensachiRules(s.hensachiBonusRules),
        hasPin: s.parentPin != null,
        sessions: await Promise.all(
          sessionRows.map(async (r) => ({
            id: r.id,
            subject: r.subject,
            unit_name: r.unitName,
            range_from: r.rangeFrom,
            range_to: r.rangeTo,
            round_number: r.roundNumber,
            minutes: r.minutes,
            points: r.points,
            bonus_points: r.bonusPoints,
            day_bonus_points: r.dayBonusPoints,
            day_type: dayTypeOf(r.localDate),
            quiz_score: r.quizScore,
            quiz_bonus_points: r.quizBonusPoints,
            hensachi: r.hensachi,
            hensachi_bonus_points: r.hensachiBonusPoints,
            hensachi_report_url: r.hensachiReportBlobKey
              ? await ctx.blobs.getUrl(r.hensachiReportBlobKey)
              : null,
            target_minutes: r.targetMinutes,
            from_task: taskSessionIds.has(r.id),
            task_title: taskTitleBySessionId.get(r.id) ?? null,
            status: r.status,
            local_date: r.localDate,
            created_at: r.createdAt.toISOString(),
            proof_photo_url: r.proofPhotoBlobKey
              ? await ctx.blobs.getUrl(r.proofPhotoBlobKey)
              : null,
            handwriting_score: r.handwritingScore,
            handwriting_comment: r.handwritingComment,
            problems: problemsBySession.get(r.id) ?? [],
          })),
        ),
        redemptions: redemptionRows.map((r) => ({
          id: r.id,
          game_minutes: r.gameMinutes,
          points_spent: r.pointsSpent,
          created_at: r.createdAt.toISOString(),
        })),
        calendar,
        todayTasks,
        taskPool: poolRows
          .map((t) => ({
            id: t.id,
            title: t.title,
            subject: t.subject,
            unit_name: t.unitName,
            range_from: t.rangeFrom,
            range_to: t.rangeTo,
            round_number: t.roundNumber,
            due_date: t.dueDate,
          }))
          .sort(bySubjectThenId),
      };
    },
  }),

  getCalendarDay: defineAction({
    description:
      "Returns one calendar day's detail for one child: the approved study sessions, the completion bonuses credited that day, and the Roblox redemptions that belong to that local date.",
    request: z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      childId: z.number().int().positive(),
    }),
    response: z.object({
      sessions: z.array(
        z.object({
          id: z.number(),
          subject: z.string(),
          unit_name: z.string().nullable(),
          range_from: z.number().nullable(),
          range_to: z.number().nullable(),
          round_number: z.number().nullable(),
          minutes: z.number(),
          points: z.number(),
          day_bonus_points: z.number(),
          quiz_score: z.number().nullable(),
          quiz_bonus_points: z.number(),
          hensachi: z.number().nullable(),
          hensachi_bonus_points: z.number(),
          handwriting_score: z.number().nullable(),
        }),
      ),
      redemptions: z.array(
        z.object({
          id: z.number(),
          game_minutes: z.number(),
          points_spent: z.number(),
        }),
      ),
      bonuses: z.array(bonusGrantShape.omit({ created_at: true })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const sessionRows = await db
        .select()
        .from(schema.studySessions)
        .where(
          and(
            eq(schema.studySessions.localDate, args.date),
            eq(schema.studySessions.childId, args.childId),
          ),
        )
        .orderBy(asc(schema.studySessions.id));
      const dayGrants = await db
        .select()
        .from(schema.bonusGrants)
        .where(
          and(
            eq(schema.bonusGrants.localDate, args.date),
            eq(schema.bonusGrants.childId, args.childId),
          ),
        )
        .orderBy(asc(schema.bonusGrants.id));
      const allRedemptions = await db
        .select()
        .from(schema.redemptions)
        .where(eq(schema.redemptions.childId, args.childId))
        .orderBy(asc(schema.redemptions.id));
      return {
        sessions: sessionRows
          .filter((r) => r.status === "approved")
          .map((r) => ({
            id: r.id,
            subject: r.subject,
            unit_name: r.unitName,
            range_from: r.rangeFrom,
            range_to: r.rangeTo,
            round_number: r.roundNumber,
            minutes: r.minutes,
            points: r.points,
            day_bonus_points: r.dayBonusPoints,
            quiz_score: r.quizScore,
            quiz_bonus_points: r.quizBonusPoints,
            hensachi: r.hensachi,
            hensachi_bonus_points: r.hensachiBonusPoints,
            handwriting_score: r.handwritingScore,
          })),
        redemptions: allRedemptions
          .filter((r) => redemptionDayKey(r) === args.date)
          .map((r) => ({
            id: r.id,
            game_minutes: r.gameMinutes,
            points_spent: r.pointsSpent,
          })),
        bonuses: dayGrants.map((g) => ({
          id: g.id,
          local_date: g.localDate,
          kind: g.kind,
          subject: g.subject,
          points: g.points,
          handwriting_avg: g.handwritingAvg,
        })),
      };
    },
  }),

  readQuizScore: defineAction({
    description:
      "Reads the score on a photo of a juku quiz/test with the vision model and returns it (null when unreadable), so the child can confirm or correct the number before completing the task with it.",
    request: z.object({
      photo: z.object({
        dataBase64: z.string().min(1).max(12_000_000),
        mimeType: z.string(),
      }),
    }),
    response: z.object({ score: z.number().nullable() }),
    async handler(ctx, args): Promise<{ score: number | null }> {
      const { dataBase64, mimeType } = args.photo;
      if (mimeType !== "image/jpeg" && mimeType !== "image/png") {
        throw new Error("写真の形式が対応していません（JPEG / PNG）");
      }
      try {
        const result = await ctx.inference.complete(
          [
            "これは小学生の塾の小テスト（テスト用紙）の写真です。",
            "用紙に書かれているテストの点数（得点）を読み取ってください。「85点」「85/100」のように書かれている得点の数字が点数です。",
            "満点の数字（100など）や問題番号、日付と間違えないでください。赤ペンで書かれた大きな数字が点数のことが多いです。",
            "点数が読み取れない場合は score を null にしてください。",
          ].join("\n"),
          {
            schema: z.object({
              score: z.number().int().min(0).max(100).nullable(),
            }),
            images: [{ dataBase64, mimeType }],
            timeout_secs: 60,
          },
        );
        return { score: result.score };
      } catch {
        return { score: null };
      }
    },
  }),

  readHensachiReport: defineAction({
    description:
      "Reads the mock-exam deviation （偏差値） for one subject from images of a mock-exam report （成績表） — a photo of the report, or the pages of its PDF rendered to images by the client — with the vision model and returns it (null when unreadable), so the child can confirm or correct the number before recording it.",
    request: z.object({
      subject: z.string().trim().min(1).max(30),
      images: z
        .array(
          z.object({
            dataBase64: z.string().min(1).max(12_000_000),
            mimeType: z.string(),
          }),
        )
        .min(1)
        .max(4),
    }),
    response: z.object({ deviation: z.number().nullable() }),
    async handler(ctx, args): Promise<{ deviation: number | null }> {
      for (const img of args.images) {
        if (img.mimeType !== "image/jpeg" && img.mimeType !== "image/png") {
          throw new Error("写真の形式が対応していません（JPEG / PNG）");
        }
      }
      try {
        const result = await ctx.inference.complete(
          [
            "これは小学生の塾の模試（公開テストなど）の成績表の画像です。",
            `成績表の中から「${args.subject}」の偏差値を読み取ってください。偏差値は「55.3」のように小数第1位までの数字です。`,
            "得点（点数）や順位、平均点、正答率と間違えないでください。「偏差値」と書かれた欄の数字が偏差値です。教科全体ではなく、指定された教科の偏差値を選んでください。",
            "その教科の偏差値が読み取れない場合は deviation を null にしてください。",
          ].join("\n"),
          {
            schema: z.object({
              deviation: z.number().min(0).max(100).nullable(),
            }),
            images: args.images.map((img) => ({
              dataBase64: img.dataBase64,
              mimeType: img.mimeType as "image/jpeg" | "image/png",
            })),
            timeout_secs: 60,
          },
        );
        return {
          deviation:
            result.deviation == null
              ? null
              : Math.round(result.deviation * 10) / 10,
        };
      } catch {
        return { deviation: null };
      }
    },
  }),

  addPoolTask: defineAction({
    description:
      "Parent action: registers a reusable task in the task pool (subject, optional title, optional deadline, and optionally the section within the subject — unit — with a page/item range or a round number, like a study log). The title may be left blank, in which case the task is named after its subject and section (e.g. 算数 計算 第3回）. When no deadline is given, one is set automatically from the child's per-subject juku weekdays (settings): the subject's next juku day strictly after today (Asia/Tokyo); subjects without configured weekdays get no deadline. No time is set at registration: days pick items from the pool and the minutes are entered on the day's list item instead (see updateDailyTaskMinutes). The section fields are copied onto the day's item and then onto the study session created when the task is completed. Requires the parent PIN when one is set.",
    request: z.object({
      childId: z.number().int().positive(),
      title: z.string().trim().max(50).optional(),
      subject: z.string().trim().min(1).max(30),
      unit: z.string().trim().min(1).max(30).optional(),
      rangeFrom: z.number().int().min(1).max(9999).optional(),
      rangeTo: z.number().int().min(1).max(9999).optional(),
      round: z.number().int().min(1).max(99).optional(),
      dueDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      await requireChild(db, args.childId);
      // No explicit deadline: fall back to the subject's next juku
      // day (strictly after today, Asia/Tokyo) from the child's
      // per-subject juku weekday settings.
      let dueDate = args.dueDate ?? null;
      if (dueDate == null) {
        const s = await loadSettings(db, args.childId);
        const days = parseJukuSchedule(s.jukuSchedule)[args.subject] ?? [];
        dueDate = nextJukuDate(jstCompletionParts(new Date()).date, days);
      }
      const unitName = args.unit ?? null;
      const rangeFrom = args.unit ? (args.rangeFrom ?? null) : null;
      const rangeTo = args.unit ? (args.rangeTo ?? null) : null;
      const roundNumber = args.unit ? (args.round ?? null) : null;
      // A blank title is allowed: name the task after its subject and
      // section, mirroring the client's sessionUnitLabel format.
      let title = args.title ?? "";
      if (!title) {
        title = args.subject;
        if (unitName) {
          let section = unitName;
          if (roundNumber != null) section += ` 第${roundNumber}回`;
          if (rangeFrom != null || rangeTo != null) {
            const from = rangeFrom != null ? String(rangeFrom) : "";
            const to = rangeTo != null ? String(rangeTo) : "";
            section += unitName === "テキスト" ? ` p.${from}〜${to}` : ` ${from}〜${to}`;
          }
          title = `${args.subject} ${section}`;
        }
      }
      const result = await db
        .insert(schema.taskPool)
        .values({
          childId: args.childId,
          title,
          subject: args.subject,
          unitName,
          rangeFrom,
          rangeTo,
          roundNumber,
          // Registration no longer asks for a time; the day's item
          // starts from this default and its minutes are edited on
          // the day's list.
          minutes: 10,
          dueDate,
        })
        .returning({ id: schema.taskPool.id });
      const inserted = result[0];
      if (!inserted) throw new Error("タスクを登録できませんでした");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  deletePoolTask: defineAction({
    description:
      "Parent action: removes a registered task from the pool. Day lists that already picked it keep their snapshot. Requires the parent PIN when one is set.",
    request: z.object({
      id: z.number().int().positive(),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      await db
        .delete(schema.taskPool)
        .where(eq(schema.taskPool.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updatePoolTask: defineAction({
    description:
      "Parent action: updates a registered pool task's own text — its title and deadline. A blank title is re-named after the task's subject and section, like at registration. The deadline can be set to a date or cleared (null). Day lists that already picked the task keep the snapshot they were picked with; the new text applies to the registered task and to future picks. Requires the parent PIN when one is set.",
    request: z.object({
      id: z.number().int().positive(),
      title: z.string().trim().max(50),
      dueDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable()
        .optional(),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      const rows = await db
        .select()
        .from(schema.taskPool)
        .where(eq(schema.taskPool.id, args.id))
        .limit(1);
      const task = rows[0];
      if (!task) throw new Error("登録タスクが見つかりません");
      // A blank title falls back to the subject/section name, the
      // same rule as registration.
      let title = args.title;
      if (!title) {
        title = task.subject;
        if (task.unitName) {
          let section = task.unitName;
          if (task.roundNumber != null) section += ` 第${task.roundNumber}回`;
          if (task.rangeFrom != null || task.rangeTo != null) {
            const from = task.rangeFrom != null ? String(task.rangeFrom) : "";
            const to = task.rangeTo != null ? String(task.rangeTo) : "";
            section +=
              task.unitName === "テキスト"
                ? ` p.${from}〜${to}`
                : ` ${from}〜${to}`;
          }
          title = `${task.subject} ${section}`;
        }
      }
      await db
        .update(schema.taskPool)
        .set({
          title,
          ...(args.dueDate !== undefined ? { dueDate: args.dueDate } : {}),
        })
        .where(eq(schema.taskPool.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  pickTaskForToday: defineAction({
    description:
      "Child action: the child picks a registered pool task for a day's list themselves (snapshot of title, subject, section/page range/round, minutes and deadline). The pick starts as approval-pending: it joins the day's list only when a parent approves it (approveDailyTask), and the child can withdraw it with removeDailyTask. Picking the same pool task twice for the same day is rejected.",
    request: z.object({
      poolId: z.number().int().positive(),
      localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const poolRows = await db
        .select()
        .from(schema.taskPool)
        .where(eq(schema.taskPool.id, args.poolId))
        .limit(1);
      const poolTask = poolRows[0];
      if (!poolTask) throw new Error("登録タスクが見つかりません");
      const existing = await db
        .select()
        .from(schema.dailyTasks)
        .where(
          and(
            eq(schema.dailyTasks.localDate, args.localDate),
            eq(schema.dailyTasks.childId, poolTask.childId),
          ),
        );
      if (existing.some((t) => t.poolId === args.poolId)) {
        throw new Error("このタスクはもう今日のリストに入っています");
      }
      const result = await db
        .insert(schema.dailyTasks)
        .values({
          childId: poolTask.childId,
          localDate: args.localDate,
          title: poolTask.title,
          subject: poolTask.subject,
          unitName: poolTask.unitName,
          rangeFrom: poolTask.rangeFrom,
          rangeTo: poolTask.rangeTo,
          roundNumber: poolTask.roundNumber,
          minutes: poolTask.minutes,
          status: "open",
          approvalStatus: "pending",
          isAuto: 0,
          poolId: poolTask.id,
          dueDate: poolTask.dueDate,
          sessionId: null,
        })
        .returning({ id: schema.dailyTasks.id });
      const inserted = result[0];
      if (!inserted) throw new Error("リストに追加できませんでした");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  pickTasksForToday: defineAction({
    description:
      "Parent action: puts several registered pool tasks onto a day's list at once (the list-based selection in task management). Tasks already on that day's list, tasks of another child and unknown ids are skipped and counted in the response. Optional per-pick edits override the title (comment) and/or deadline for the day's copy only — the registered pool task itself is unchanged; a null deadline in an edit clears the deadline for that day's copy, and a blank title falls back to the pool task's title. Requires the parent PIN when one is set.",
    request: z.object({
      childId: z.number().int().positive(),
      poolIds: z.array(z.number().int().positive()).min(1).max(100),
      localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      edits: z
        .array(
          z.object({
            poolId: z.number().int().positive(),
            title: z.string().trim().max(50).optional(),
            dueDate: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/)
              .nullable()
              .optional(),
          }),
        )
        .max(100)
        .optional(),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ added: z.number(), skipped: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      await requireChild(db, args.childId);
      const uniqueIds = [...new Set(args.poolIds)];
      const poolRows = await db
        .select()
        .from(schema.taskPool)
        .where(
          and(
            inArray(schema.taskPool.id, uniqueIds),
            eq(schema.taskPool.childId, args.childId),
          ),
        );
      const existing = await db
        .select()
        .from(schema.dailyTasks)
        .where(
          and(
            eq(schema.dailyTasks.localDate, args.localDate),
            eq(schema.dailyTasks.childId, args.childId),
          ),
        );
      const alreadyPicked = new Set(
        existing
          .map((t) => t.poolId)
          .filter((id): id is number => id != null),
      );
      const editByPoolId = new Map(
        (args.edits ?? []).map((e) => [e.poolId, e]),
      );
      const toAdd = poolRows.filter((p) => !alreadyPicked.has(p.id));
      for (const p of toAdd) {
        const edit = editByPoolId.get(p.id);
        await db.insert(schema.dailyTasks).values({
          childId: args.childId,
          localDate: args.localDate,
          title: edit?.title ? edit.title : p.title,
          subject: p.subject,
          unitName: p.unitName,
          rangeFrom: p.rangeFrom,
          rangeTo: p.rangeTo,
          roundNumber: p.roundNumber,
          minutes: p.minutes,
          status: "open",
          isAuto: 0,
          poolId: p.id,
          dueDate:
            edit && edit.dueDate !== undefined ? edit.dueDate : p.dueDate,
          sessionId: null,
        });
      }
      ctx.invalidateQueries();
      return {
        added: toAdd.length,
        skipped: uniqueIds.length - toAdd.length,
      };
    },
  }),

  deleteDailyTask: defineAction({
    description:
      "Parent action: deletes a task-list item. A study session already created from it is kept. Requires the parent PIN when one is set.",
    request: z.object({
      id: z.number().int().positive(),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      await db
        .delete(schema.dailyTasks)
        .where(eq(schema.dailyTasks.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  approveDailyTask: defineAction({
    description:
      "Parent action: approves a child's own pick for a day's list, so the item joins the list and can be completed. Requires the parent PIN when one is set.",
    request: z.object({
      id: z.number().int().positive(),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      const rows = await db
        .select()
        .from(schema.dailyTasks)
        .where(eq(schema.dailyTasks.id, args.id))
        .limit(1);
      const task = rows[0];
      if (!task) throw new Error("タスクが見つかりません");
      await db
        .update(schema.dailyTasks)
        .set({ approvalStatus: "approved" })
        .where(eq(schema.dailyTasks.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  approveDailyTasks: defineAction({
    description:
      "Parent action: approves several of a child's own picks for a day's list in one go (the parent checks the picks in a checklist — checked by default — and approves the checked ones together), so they join the list and can be completed. Unknown ids are skipped; the response reports how many were approved. Requires the parent PIN when one is set.",
    request: z.object({
      ids: z.array(z.number().int().positive()).min(1).max(100),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ approved: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      const rows = await db
        .select({ id: schema.dailyTasks.id })
        .from(schema.dailyTasks)
        .where(
          and(
            inArray(schema.dailyTasks.id, args.ids),
            eq(schema.dailyTasks.approvalStatus, "pending"),
          ),
        );
      if (rows.length > 0) {
        await db
          .update(schema.dailyTasks)
          .set({ approvalStatus: "approved" })
          .where(
            inArray(
              schema.dailyTasks.id,
              rows.map((r) => r.id),
            ),
          );
      }
      ctx.invalidateQueries();
      return { approved: rows.length };
    },
  }),

  removeDailyTask: defineAction({
    description:
      "Child action: withdraws an open day-list item — a pending pick the child changed their mind about, or an approved item they no longer plan to do (changing their selection). A completed item cannot be removed this way.",
    request: z.object({
      id: z.number().int().positive(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.dailyTasks)
        .where(eq(schema.dailyTasks.id, args.id))
        .limit(1);
      const task = rows[0];
      if (!task) throw new Error("タスクが見つかりません");
      if (task.status === "done") {
        throw new Error("完了したタスクは取り消せません");
      }
      await db
        .delete(schema.dailyTasks)
        .where(eq(schema.dailyTasks.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateDailyTaskMinutes: defineAction({
    description:
      "Sets the planned minutes on an open day-list item. The time for a task is entered here, on the day's list, not when the task is registered in the pool; completing the task later creates its study session with these minutes. A completed item's minutes can no longer be changed, because its session already exists.",
    request: z.object({
      id: z.number().int().positive(),
      minutes: z.number().int().min(1).max(600),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.dailyTasks)
        .where(eq(schema.dailyTasks.id, args.id))
        .limit(1);
      const task = rows[0];
      if (!task) throw new Error("タスクが見つかりません");
      if (task.status === "done") {
        throw new Error("完了したタスクの時間は変えられません");
      }
      await db
        .update(schema.dailyTasks)
        .set({ minutes: args.minutes })
        .where(eq(schema.dailyTasks.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  completeDailyTask: defineAction({
    description:
      "Child action: checks a task-list item as done, which creates a pending study session from the task's subject, section/page range/round and minutes and links it to the task for parent approval. Task completions earn no time-based points: their points come from the completion bonuses evaluated when a parent approves (per-subject and all-day), plus the per-subject quiz bonus when the child reports a quiz score with the completion. (Time-based points remain only for self-study-room visits.) The child may attach a photo of the finished work (the app scores its handwriting neatness). carryOver is accepted for compatibility but no longer offered in the UI — whether the same task also goes on tomorrow's list is now the parent's choice at approval time (approveSession's carryToTomorrow).",
    request: z.object({
      id: z.number().int().positive(),
      carryOver: z.boolean().optional(),
      quizScore: z.number().int().min(0).max(100).optional(),
      proofPhoto: z
        .object({
          dataBase64: z.string().min(1).max(12_000_000),
          mimeType: z.string(),
        })
        .optional(),
    }),
    response: z.object({
      sessionId: z.number(),
      points: z.number(),
      quizBonusPoints: z.number(),
      handwritingScore: z.number().nullable(),
      handwritingComment: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.dailyTasks)
        .where(eq(schema.dailyTasks.id, args.id))
        .limit(1);
      const task = rows[0];
      if (!task) throw new Error("タスクが見つかりません");
      if (task.status === "done") {
        throw new Error("このタスクはもう完了しています");
      }
      if (task.approvalStatus !== "approved") {
        throw new Error("保護者の承認待ちです。承認されると完了できます");
      }
      const s = await loadSettings(db, task.childId);
      // Completion is now; the instant is kept on the session for the
      // record. No time-based points for tasks: the session's own
      // points are just the quiz bonus (usually 0); the real points
      // arrive as completion bonuses when a parent approves.
      const completedAt = new Date();
      const quizScore = args.quizScore ?? null;
      const quizBonusPoints = computeQuizBonus(
        task.subject,
        quizScore,
        parseQuizRules(s.quizBonusRules),
      );
      const points = quizBonusPoints;
      let proofPhotoBlobKey: string | null = null;
      let handwriting: { score: number; comment: string } | null = null;
      if (args.proofPhoto) {
        const { dataBase64, mimeType } = args.proofPhoto;
        if (
          mimeType !== "image/jpeg" &&
          mimeType !== "image/png" &&
          mimeType !== "image/webp"
        ) {
          throw new Error("写真の形式が対応していません（JPEG / PNG / WebP）");
        }
        const bytes = Uint8Array.from(atob(dataBase64), (c) =>
          c.charCodeAt(0),
        );
        proofPhotoBlobKey = `proof/${Date.now().toString(36)}-${Math.floor(
          Math.random() * 1e12,
        ).toString(36)}`;
        await ctx.blobs.put(proofPhotoBlobKey, bytes, {
          contentType: mimeType,
        });
        // The app scores the handwriting itself; the vision model only
        // accepts JPEG / PNG, so other formats stay unscored.
        if (mimeType === "image/jpeg" || mimeType === "image/png") {
          handwriting = await scoreHandwriting(
            ctx,
            { dataBase64, mimeType },
            task.subject,
          );
        }
      }
      const result = await db
        .insert(schema.studySessions)
        .values({
          childId: task.childId,
          subject: task.subject,
          unitName: task.unitName,
          rangeFrom: task.rangeFrom,
          rangeTo: task.rangeTo,
          roundNumber: task.roundNumber,
          minutes: task.minutes,
          points,
          bonusPoints: 0,
          dayBonusPoints: 0,
          quizScore,
          quizBonusPoints,
          hensachi: null,
          hensachiBonusPoints: 0,
          hensachiReportBlobKey: null,
          targetMinutes: null,
          status: "pending",
          localDate: task.localDate,
          proofPhotoBlobKey,
          handwritingScore: handwriting?.score ?? null,
          handwritingComment: handwriting?.comment ?? null,
          completedAt,
        })
        .returning({ id: schema.studySessions.id });
      const inserted = result[0];
      if (!inserted) throw new Error("記録に失敗しました");
      await db
        .update(schema.dailyTasks)
        .set({ status: "done", sessionId: inserted.id })
        .where(eq(schema.dailyTasks.id, args.id));
      if (args.carryOver) {
        await copyTaskToNextDay(db, task);
      }
      ctx.invalidateQueries();
      return {
        sessionId: inserted.id,
        points,
        quizBonusPoints,
        handwritingScore: handwriting?.score ?? null,
        handwritingComment: handwriting?.comment ?? null,
      };
    },
  }),

  logSelfStudyRoom: defineAction({
    description:
      "Child action: records a visit to the juku self-study room （自習室） in 30-minute units. Creates a pending study session with subject 自習室 whose points are the normal study rate for the minutes plus the day-type bonus, judged by the completion time (the moment of this call, Asia/Tokyo) like a task completion; a parent approves it the same way as any other session.",
    request: z.object({
      childId: z.number().int().positive(),
      minutes: z.number().int().min(30).max(360),
      localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }),
    response: z.object({
      id: z.number(),
      points: z.number(),
      dayBonusPoints: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireChild(db, args.childId);
      if (args.minutes % 30 !== 0) {
        throw new Error("自習室は30分単位で記録してください");
      }
      const s = await loadSettings(db, args.childId);
      const completedAt = new Date();
      const completion = jstCompletionParts(completedAt);
      const dayType = dayTypeOf(completion.date);
      const dayResult = computePoints(
        args.minutes,
        s.studyMinutesPerPoint,
        dayType,
        s.weekdayBonusPercent,
        s.weekendBonusPercent,
        dayType === "weekend"
          ? s.weekendBonusDeadline
          : s.weekdayBonusDeadline,
        completion.hhmm,
      );
      const result = await db
        .insert(schema.studySessions)
        .values({
          childId: args.childId,
          subject: "自習室",
          unitName: null,
          rangeFrom: null,
          rangeTo: null,
          roundNumber: null,
          minutes: args.minutes,
          points: dayResult.points,
          bonusPoints: 0,
          dayBonusPoints: dayResult.dayBonusPoints,
          quizScore: null,
          quizBonusPoints: 0,
          hensachi: null,
          hensachiBonusPoints: 0,
          hensachiReportBlobKey: null,
          targetMinutes: null,
          status: "pending",
          localDate: args.localDate,
          proofPhotoBlobKey: null,
          handwritingScore: null,
          handwritingComment: null,
          completedAt,
        })
        .returning({ id: schema.studySessions.id });
      const inserted = result[0];
      if (!inserted) throw new Error("記録に失敗しました");
      ctx.invalidateQueries();
      return {
        id: inserted.id,
        points: dayResult.points,
        dayBonusPoints: dayResult.dayBonusPoints,
      };
    },
  }),

  logQuizScore: defineAction({
    description:
      "Child action: records a juku quiz （小テスト） score on its own, separate from any task — the child enters it only when there was a quiz. Creates a pending study session for the chosen subject with 0 minutes whose points are the per-subject quiz bonus for the score when a rule matches, or the score divided by 10 (rounded) when no rule matches, so a recorded quiz always counts toward points once a parent approves it like any other session; the score stays visible in history. The child may attach the photo of the quiz paper (the one the score was read from, via readQuizScore) as proof; it is stored like a task proof photo and deleted on approval. No handwriting scoring runs on it.",
    request: z.object({
      childId: z.number().int().positive(),
      subject: z.string().trim().min(1).max(30),
      score: z.number().int().min(0).max(100),
      localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      proofPhoto: z
        .object({
          dataBase64: z.string().min(1).max(12_000_000),
          mimeType: z.string(),
        })
        .optional(),
    }),
    response: z.object({
      id: z.number(),
      quizBonusPoints: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireChild(db, args.childId);
      const s = await loadSettings(db, args.childId);
      // Points for a standalone quiz record: the per-subject quiz
      // bonus when a rule matches; otherwise the score ÷ 10 (rounded,
      // the same convention as the handwriting-average bonus), so a
      // recorded quiz always counts toward points.
      const ruleBonus = computeQuizBonus(
        args.subject,
        args.score,
        parseQuizRules(s.quizBonusRules),
      );
      const quizBonusPoints =
        ruleBonus > 0 ? ruleBonus : Math.round(args.score / 10);
      let proofPhotoBlobKey: string | null = null;
      if (args.proofPhoto) {
        const { dataBase64, mimeType } = args.proofPhoto;
        if (
          mimeType !== "image/jpeg" &&
          mimeType !== "image/png" &&
          mimeType !== "image/webp"
        ) {
          throw new Error("写真の形式が対応していません（JPEG / PNG / WebP）");
        }
        const bytes = Uint8Array.from(atob(dataBase64), (c) =>
          c.charCodeAt(0),
        );
        proofPhotoBlobKey = `proof/${Date.now().toString(36)}-${Math.floor(
          Math.random() * 1e12,
        ).toString(36)}`;
        await ctx.blobs.put(proofPhotoBlobKey, bytes, {
          contentType: mimeType,
        });
      }
      const result = await db
        .insert(schema.studySessions)
        .values({
          childId: args.childId,
          subject: args.subject,
          unitName: "小テスト",
          rangeFrom: null,
          rangeTo: null,
          roundNumber: null,
          minutes: 0,
          points: quizBonusPoints,
          bonusPoints: 0,
          dayBonusPoints: 0,
          quizScore: args.score,
          quizBonusPoints,
          hensachi: null,
          hensachiBonusPoints: 0,
          hensachiReportBlobKey: null,
          targetMinutes: null,
          status: "pending",
          localDate: args.localDate,
          proofPhotoBlobKey,
          handwritingScore: null,
          handwritingComment: null,
          completedAt: new Date(),
        })
        .returning({ id: schema.studySessions.id });
      const inserted = result[0];
      if (!inserted) throw new Error("記録に失敗しました");
      ctx.invalidateQueries();
      return { id: inserted.id, quizBonusPoints };
    },
  }),

  logHensachi: defineAction({
    description:
      "Child action: records a mock-exam deviation （偏差値） on its own, in the same fixed-section style as the quiz score — separate from any task, entered only when there was a mock exam. Creates a pending study session for the chosen subject with 0 minutes whose points are the per-subject deviation bonus for the value when a parent-set rule matches (no rule matched = 0 points, the deviation is still recorded and shown). The child may attach the report itself: the original PDF is stored as the session's report attachment (shown to the parent at approval), or a photo of the report as the proof photo. The value is stored rounded to one decimal.",
    request: z.object({
      childId: z.number().int().positive(),
      subject: z.string().trim().min(1).max(30),
      deviation: z.number().min(0).max(100),
      localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      reportPdf: z
        .object({
          dataBase64: z.string().min(1).max(16_000_000),
          mimeType: z.string(),
        })
        .optional(),
      proofPhoto: z
        .object({
          dataBase64: z.string().min(1).max(12_000_000),
          mimeType: z.string(),
        })
        .optional(),
    }),
    response: z.object({
      id: z.number(),
      hensachiBonusPoints: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireChild(db, args.childId);
      const s = await loadSettings(db, args.childId);
      const deviation = Math.round(args.deviation * 10) / 10;
      const hensachiBonusPoints = computeHensachiBonus(
        args.subject,
        deviation,
        parseHensachiRules(s.hensachiBonusRules),
      );
      let hensachiReportBlobKey: string | null = null;
      if (args.reportPdf) {
        if (args.reportPdf.mimeType !== "application/pdf") {
          throw new Error("成績表はPDFで選んでください");
        }
        const bytes = Uint8Array.from(atob(args.reportPdf.dataBase64), (c) =>
          c.charCodeAt(0),
        );
        hensachiReportBlobKey = `report/${Date.now().toString(36)}-${Math.floor(
          Math.random() * 1e12,
        ).toString(36)}`;
        await ctx.blobs.put(hensachiReportBlobKey, bytes, {
          contentType: "application/pdf",
        });
      }
      let proofPhotoBlobKey: string | null = null;
      if (args.proofPhoto) {
        const { dataBase64, mimeType } = args.proofPhoto;
        if (
          mimeType !== "image/jpeg" &&
          mimeType !== "image/png" &&
          mimeType !== "image/webp"
        ) {
          throw new Error("写真の形式が対応していません（JPEG / PNG / WebP）");
        }
        const bytes = Uint8Array.from(atob(dataBase64), (c) =>
          c.charCodeAt(0),
        );
        proofPhotoBlobKey = `proof/${Date.now().toString(36)}-${Math.floor(
          Math.random() * 1e12,
        ).toString(36)}`;
        await ctx.blobs.put(proofPhotoBlobKey, bytes, {
          contentType: mimeType,
        });
      }
      const result = await db
        .insert(schema.studySessions)
        .values({
          childId: args.childId,
          subject: args.subject,
          unitName: "模試",
          rangeFrom: null,
          rangeTo: null,
          roundNumber: null,
          minutes: 0,
          points: hensachiBonusPoints,
          bonusPoints: 0,
          dayBonusPoints: 0,
          quizScore: null,
          quizBonusPoints: 0,
          hensachi: deviation,
          hensachiBonusPoints,
          hensachiReportBlobKey,
          targetMinutes: null,
          status: "pending",
          localDate: args.localDate,
          proofPhotoBlobKey,
          handwritingScore: null,
          handwritingComment: null,
          completedAt: new Date(),
        })
        .returning({ id: schema.studySessions.id });
      const inserted = result[0];
      if (!inserted) throw new Error("記録に失敗しました");
      ctx.invalidateQueries();
      return { id: inserted.id, hensachiBonusPoints };
    },
  }),

  approveSession: defineAction({
    description:
      "Parent action: approves a pending study session so its points join the balance. On approval the session's proof photo is deleted (the photo is only needed until a parent has checked it); the handwriting score and comment stay on the record. Approving also evaluates the completion bonuses: the per-subject bonus when the session's subject is fully finished and approved for its day, a handwriting bonus at the same moment (the average handwriting score of that day's approved sessions in the subject, divided by 10 and rounded, as points — only when at least one session that day has a score), and the all-day bonus credited to the next day when the whole day is. With carryToTomorrow, when the session came from a day-list task, a copy of that task is also put on tomorrow's list (the parent's choice replaces the child's old \"done for today, continues tomorrow\" button).",
    request: z.object({
      id: z.number().int().positive(),
      pin: z.string().max(12).optional(),
      carryToTomorrow: z.boolean().optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      const rows = await db
        .select()
        .from(schema.studySessions)
        .where(eq(schema.studySessions.id, args.id))
        .limit(1);
      const row = rows[0];
      await db
        .update(schema.studySessions)
        .set({ status: "approved", proofPhotoBlobKey: null })
        .where(eq(schema.studySessions.id, args.id));
      if (row?.proofPhotoBlobKey) {
        // The approval stands even if the photo cleanup fails.
        try {
          await ctx.blobs.delete(row.proofPhotoBlobKey);
        } catch {
          // ignore: an orphaned blob is harmless.
        }
      }
      if (row) {
        await grantCompletionBonuses(
          db,
          row.childId,
          row.localDate,
          row.subject,
        );
        if (args.carryToTomorrow) {
          const linked = await db
            .select()
            .from(schema.dailyTasks)
            .where(eq(schema.dailyTasks.sessionId, row.id))
            .limit(1);
          const task = linked[0];
          if (task) await copyTaskToNextDay(db, task);
        }
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  rejectSession: defineAction({
    description: "Parent action: deletes a pending study session that was not actually studied, along with its attached proof photo and deviation report files. When the session came from a day-list task, that task is returned to unfinished (open, unlinked) so it no longer sits in the confirming state and the child can complete it again.",
    request: z.object({
      id: z.number().int().positive(),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      const rows = await db
        .select()
        .from(schema.studySessions)
        .where(eq(schema.studySessions.id, args.id))
        .limit(1);
      const row = rows[0];
      await db
        .delete(schema.studySessions)
        .where(eq(schema.studySessions.id, args.id));
      // A rejected completion must not leave its day-list task stuck
      // as done / awaiting confirmation: reopen it and drop the link
      // to the deleted session.
      await db
        .update(schema.dailyTasks)
        .set({ status: "open", sessionId: null })
        .where(eq(schema.dailyTasks.sessionId, args.id));
      for (const key of [row?.proofPhotoBlobKey, row?.hensachiReportBlobKey]) {
        if (key) {
          try {
            await ctx.blobs.delete(key);
          } catch {
            // ignore: an orphaned blob is harmless.
          }
        }
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  scoreHandwriting: defineAction({
    description:
      "Parent action: re-runs the app's handwriting-neatness scoring (0-100) on a session's proof photo, e.g. when the first scoring failed. The client re-sends the photo it is displaying, since blob bytes are not readable server-side. Requires the parent PIN when one is set.",
    request: z.object({
      id: z.number().int().positive(),
      photo: z.object({
        dataBase64: z.string().min(1).max(12_000_000),
        mimeType: z.string(),
      }),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      score: z.number().nullable(),
      comment: z.string().nullable(),
    }),
    async handler(ctx, args): Promise<{ ok: true; score: number | null; comment: string | null }> {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);
      const rows = await db
        .select()
        .from(schema.studySessions)
        .where(eq(schema.studySessions.id, args.id))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("記録が見つかりません");
      if (!row.proofPhotoBlobKey) throw new Error("写真がない記録は採点できません");
      const { dataBase64, mimeType } = args.photo;
      if (mimeType !== "image/jpeg" && mimeType !== "image/png") {
        throw new Error("この写真の形式は採点できません（JPEG / PNG のみ）");
      }
      const scored = await scoreHandwriting(
        ctx,
        { dataBase64, mimeType },
        row.subject,
      );
      if (!scored) {
        throw new Error("採点できませんでした。少し待ってもう一度試してください");
      }
      await db
        .update(schema.studySessions)
        .set({
          handwritingScore: scored.score,
          handwritingComment: scored.comment,
        })
        .where(eq(schema.studySessions.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const, score: scored.score, comment: scored.comment };
    },
  }),

  startPlay: defineAction({
    description:
      "Starts a Roblox play-timer session: points drain in real time as minutes pass, and past the purchased time the session auto-extends at the locked-in surcharge percent until the balance runs out. The surcharge is the weekday-morning rate when the session starts in that frame. Requires the parent PIN when one is set.",
    request: z.object({
      childId: z.number().int().positive(),
      gameMinutes: z.number().int().min(1).max(600),
      localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      localTime: z
        .string()
        .regex(/^\d{2}:\d{2}$/)
        .optional(),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({
      id: z.number(),
      surchargePercent: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await requireChild(db, args.childId);
      const s = await loadSettings(db, args.childId);
      checkPin(s.parentPin, args.pin);
      const existing = await db
        .select()
        .from(schema.playSessions)
        .where(
          and(
            eq(schema.playSessions.status, "active"),
            eq(schema.playSessions.childId, args.childId),
          ),
        )
        .limit(1);
      if (existing[0]) {
        throw new Error("すでにプレイ中です。先に終わらせてください");
      }
      const cost = args.gameMinutes * s.pointsPerGameMinute;
      const balance = await computeBalance(db, args.childId);
      if (balance < cost) {
        throw new Error(
          `ポイントが足りません（あと ${cost - balance} ポイント必要です）`,
        );
      }
      let surchargePercent = s.extensionSurchargePercent;
      if (
        s.weekdayMorningExtensionSurchargePercent != null &&
        args.localTime &&
        dayTypeOf(args.localDate) === "weekday"
      ) {
        const [h = 0, m = 0] = args.localTime.split(":").map(Number);
        const mins = h * 60 + m;
        if (
          mins >= s.morningStartHour * 60 &&
          mins < s.morningEndHour * 60
        ) {
          surchargePercent = s.weekdayMorningExtensionSurchargePercent;
        }
      }
      const result = await db
        .insert(schema.playSessions)
        .values({
          childId: args.childId,
          startedAt: new Date(),
          status: "active",
          initialMinutes: args.gameMinutes,
          addedMinutes: 0,
          addedCost: 0,
          penaltyPoints: 0,
          surchargePercent,
          pointsSpent: 0,
          localDate: args.localDate,
        })
        .returning({ id: schema.playSessions.id });
      const inserted = result[0];
      if (!inserted) throw new Error("プレイを開始できませんでした");
      ctx.invalidateQueries();
      return { id: inserted.id, surchargePercent };
    },
  }),

  addPlayTime: defineAction({
    description:
      "Adds purchased minutes to the active play session. Additions of 5 minutes or more cost a surcharge premium (the session's locked-in surcharge percent on top of the normal cost).",
    request: z.object({
      id: z.number().int().positive(),
      minutes: z.number().int().min(1).max(600),
    }),
    response: z.object({ ok: z.literal(true), addedCost: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; addedCost: number }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.playSessions)
        .where(eq(schema.playSessions.id, args.id))
        .limit(1);
      const session = rows[0];
      if (!session || session.status !== "active") {
        throw new Error("プレイ中ではありません");
      }
      const s = await loadSettings(db, session.childId);
      const premium =
        args.minutes >= 5
          ? Math.ceil(
              (args.minutes *
                s.pointsPerGameMinute *
                session.surchargePercent) /
                100,
            )
          : 0;
      const cost = args.minutes * s.pointsPerGameMinute + premium;
      const balance = await computeBalance(db, session.childId);
      if (balance < cost) {
        throw new Error(
          `ポイントが足りません（あと ${cost - balance} ポイント必要です）`,
        );
      }
      await db
        .update(schema.playSessions)
        .set({
          addedMinutes: session.addedMinutes + args.minutes,
          addedCost: session.addedCost + cost,
        })
        .where(eq(schema.playSessions.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const, addedCost: cost };
    },
  }),

  reportMissedCheck: defineAction({
    description:
      "Charges the missed-check penalty (one game minute's worth of points) on the active play session when the child did not tap the check button within 30 seconds.",
    request: z.object({
      id: z.number().int().positive(),
    }),
    response: z.object({ ok: z.literal(true), penaltyPoints: z.number() }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; penaltyPoints: number }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.playSessions)
        .where(eq(schema.playSessions.id, args.id))
        .limit(1);
      const session = rows[0];
      if (!session || session.status !== "active") {
        throw new Error("プレイ中ではありません");
      }
      const s = await loadSettings(db, session.childId);
      const penalty = s.pointsPerGameMinute;
      await db
        .update(schema.playSessions)
        .set({ penaltyPoints: session.penaltyPoints + penalty })
        .where(eq(schema.playSessions.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const, penaltyPoints: penalty };
    },
  }),

  endPlay: defineAction({
    description:
      "Ends the active play session, caps the charge at the available balance, and writes the final charge as one redemption row (played minutes and points spent) for the calendar and history.",
    request: z.object({
      id: z.number().int().positive(),
    }),
    response: z.object({
      ok: z.literal(true),
      gameMinutes: z.number(),
      pointsSpent: z.number(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; gameMinutes: number; pointsSpent: number }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.playSessions)
        .where(eq(schema.playSessions.id, args.id))
        .limit(1);
      const session = rows[0];
      if (!session || session.status !== "active") {
        throw new Error("プレイ中ではありません");
      }
      const s = await loadSettings(db, session.childId);
      const rate = s.pointsPerGameMinute;
      const now = new Date();
      const spentSoFar = playSpentSoFar(session, rate, now);
      // Balance available to this session = the child's balance plus
      // what this session itself has already been charged in it.
      const available = (await computeBalance(db, session.childId)) + spentSoFar;
      const purchased = session.initialMinutes + session.addedMinutes;
      const premium = session.addedCost - session.addedMinutes * rate;
      const fixed = premium + session.penaltyPoints;
      const costAt = (mins: number) =>
        Math.min(mins, purchased) * rate +
        Math.floor(
          (Math.max(0, mins - purchased) * rate * (100 + session.surchargePercent)) /
            100,
        ) +
        fixed;
      let played = playElapsedMinutes(session, now);
      if (costAt(played) > available) {
        const perOvertimeMinute = (rate * (100 + session.surchargePercent)) / 100;
        played =
          perOvertimeMinute > 0
            ? purchased +
              Math.max(
                0,
                Math.floor(
                  (available - fixed - purchased * rate) / perOvertimeMinute,
                ),
              )
            : purchased;
        if (played < 0) played = 0;
        if (costAt(played) > available && played > 0) played -= 1;
      }
      const pointsSpent = Math.min(costAt(played), available);
      await db
        .update(schema.playSessions)
        .set({ status: "ended", endedAt: now, pointsSpent })
        .where(eq(schema.playSessions.id, args.id));
      if (pointsSpent > 0 || played > 0) {
        await db.insert(schema.redemptions).values({
          childId: session.childId,
          gameMinutes: played,
          pointsSpent,
          localDate: session.localDate,
        });
      }
      ctx.invalidateQueries();
      return { ok: true as const, gameMinutes: played, pointsSpent };
    },
  }),

  updateSettings: defineAction({
    description:
      "Parent action: changes one child's study-minutes-per-point and points-per-game-minute rates, the weekday and weekend/holiday bonus percents with their optional completion-time deadlines (\"HH:MM\"; the bonus applies only when the child completed the study by that time, judged by the completion time and never the approval time; null = no time condition), the completion bonuses (flat points per subject fully finished and approved in a day, and flat points for the next day when a whole day was finished and approved; 0 turns either off), the speed-bonus tiers, the play-extension surcharge percent (with an optional higher weekday-morning rate and its time window), the handwriting neatness threshold, the per-subject quiz-bonus and deviation-bonus rules, and optionally the per-subject juku weekdays used to auto-set pool-task deadlines.",
    request: z.object({
      childId: z.number().int().positive(),
      studyMinutesPerPoint: z.number().int().min(1).max(120),
      pointsPerGameMinute: z.number().int().min(1).max(100),
      weekdayBonusPercent: z.number().int().min(0).max(300),
      weekendBonusPercent: z.number().int().min(0).max(300),
      weekdayBonusDeadline: z
        .string()
        .regex(/^\d{2}:\d{2}$/)
        .nullable(),
      weekendBonusDeadline: z
        .string()
        .regex(/^\d{2}:\d{2}$/)
        .nullable(),
      subjectCompleteBonusPoints: z.number().int().min(0).max(1000),
      allCompleteBonusPoints: z.number().int().min(0).max(1000),
      speedBonusTiers: z.array(speedTierSchema).max(5),
      extensionSurchargePercent: z.number().int().min(0).max(300),
      weekdayMorningExtensionSurchargePercent: z
        .number()
        .int()
        .min(0)
        .max(300)
        .nullable(),
      morningStartHour: z.number().int().min(0).max(23),
      morningEndHour: z.number().int().min(1).max(24),
      neatThreshold: z.number().int().min(0).max(100),
      quizBonusRules: z.array(quizRuleSchema).max(20),
      hensachiBonusRules: z.array(hensachiRuleSchema).max(20),
      // Per-subject juku weekdays (0=Sunday..6=Saturday) used to
      // auto-set pool-task deadlines; optional so older callers keep
      // the stored schedule.
      jukuSchedule: jukuScheduleSchema.optional(),
      pin: z.string().max(12).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await requireChild(db, args.childId);
      const s = await loadSettings(db, args.childId);
      checkPin(s.parentPin, args.pin);
      await db
        .update(schema.settings)
        .set({
          studyMinutesPerPoint: args.studyMinutesPerPoint,
          pointsPerGameMinute: args.pointsPerGameMinute,
          weekdayBonusPercent: args.weekdayBonusPercent,
          weekendBonusPercent: args.weekendBonusPercent,
          weekdayBonusDeadline: args.weekdayBonusDeadline,
          weekendBonusDeadline: args.weekendBonusDeadline,
          subjectCompleteBonusPoints: args.subjectCompleteBonusPoints,
          allCompleteBonusPoints: args.allCompleteBonusPoints,
          speedBonusTiers: JSON.stringify(args.speedBonusTiers),
          extensionSurchargePercent: args.extensionSurchargePercent,
          weekdayMorningExtensionSurchargePercent:
            args.weekdayMorningExtensionSurchargePercent,
          morningStartHour: args.morningStartHour,
          morningEndHour: args.morningEndHour,
          neatThreshold: args.neatThreshold,
          quizBonusRules: JSON.stringify(args.quizBonusRules),
          hensachiBonusRules: JSON.stringify(args.hensachiBonusRules),
          ...(args.jukuSchedule
            ? { jukuSchedule: JSON.stringify(args.jukuSchedule) }
            : {}),
        })
        .where(eq(schema.settings.id, s.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  resetPointsData: defineAction({
    description:
      "Parent-requested test reset: wipes every point-earning/spending record for ALL children — study sessions (with their problem records and attached proof/report files), completion-bonus grants, redemptions, play sessions, and all day-list items (today's tasks return to their initial, empty state) — so every balance returns to 0. Children, the task pool, and all settings (rates, bonus rules, juku weekdays, PIN) are kept. Guarded by a literal confirmation string so it cannot fire accidentally; not called from the UI.",
    request: z.object({
      confirm: z.literal("ポイントをリセット"),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      // Best-effort cleanup of the files attached to study sessions
      // (proof photos and deviation reports) before their rows go.
      const sessions = await db
        .select({
          proof: schema.studySessions.proofPhotoBlobKey,
          report: schema.studySessions.hensachiReportBlobKey,
        })
        .from(schema.studySessions);
      for (const r of sessions) {
        for (const key of [r.proof, r.report]) {
          if (key) {
            try {
              await ctx.blobs.delete(key);
            } catch {
              // Cleanup only; the reset stands even if a file is gone.
            }
          }
        }
      }
      await db.delete(schema.problemRecords);
      await db.delete(schema.studySessions);
      await db.delete(schema.bonusGrants);
      await db.delete(schema.redemptions);
      await db.delete(schema.playSessions);
      await db.delete(schema.dailyTasks);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  clearDailyTasksOnce: defineAction({
    description:
      "Parent-requested one-time clear: deletes every day-list item (やることタスク) for ALL children and ALL days, so each child's 今日やること list starts empty for testing. Study sessions, points, children, the task pool, and all settings are kept. Guarded by a literal confirmation string so it cannot fire accidentally; not called from the UI.",
    request: z.object({
      confirm: z.literal("やることタスクを削除"),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.dailyTasks);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setPin: defineAction({
    description:
      "Parent action: sets or clears the 4-digit family parent PIN (kept in sync across every child's settings row). Changing an existing PIN requires the current one.",
    request: z.object({
      newPin: z.string().regex(/^\d{4}$/).nullable(),
      currentPin: z.string().max(12).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.currentPin);
      // No where clause: the PIN is family-wide, so every child's
      // settings row gets the same value.
      await db.update(schema.settings).set({ parentPin: args.newPin });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  exportData: defineAction({
    description:
      "Parent action: exports ALL of the app's data as one JSON document (returned as a string the client downloads as minna-benkyo-points-export.json) in the new system's table shape — children, child_settings, app_settings, task_pool, today_tasks, point_ledger, self_study_records, mini_tests, mock_exams, play_sessions — for migration to Supabase. Rows reference each other with string keys (child_key, pool_key, ledger_key, ref_key) instead of numeric ids or UUIDs; dates are YYYY-MM-DD and datetimes are ISO with the +09:00 offset; photos and report PDFs are exported as their storage paths only. Study sessions are split across today_tasks / self_study_records / mini_tests / mock_exams by what they are, and the point ledger is derived from sessions, completion-bonus grants and redemptions (spending is negative). The parent PIN is never included (app_settings only records whether one is set). Requires the parent PIN when one is set.",
    request: z.object({
      pin: z.string().max(12).optional(),
    }),
    response: exportResponse,
    async handler(ctx, args): Promise<ExportResponse> {
      const db = ctx.db<typeof schema>();
      checkPin(await familyPin(db), args.pin);

      const childRows = await db
        .select()
        .from(schema.children)
        .orderBy(asc(schema.children.id));
      const poolRows = await db
        .select()
        .from(schema.taskPool)
        .orderBy(asc(schema.taskPool.id));
      const taskRows = await db
        .select()
        .from(schema.dailyTasks)
        .orderBy(asc(schema.dailyTasks.id));
      const sessionRows = await db
        .select()
        .from(schema.studySessions)
        .orderBy(asc(schema.studySessions.id));
      const grantRows = await db
        .select()
        .from(schema.bonusGrants)
        .orderBy(asc(schema.bonusGrants.id));
      const redemptionRows = await db
        .select()
        .from(schema.redemptions)
        .orderBy(asc(schema.redemptions.id));
      const playRows = await db
        .select()
        .from(schema.playSessions)
        .orderBy(asc(schema.playSessions.id));
      const problemRows = await db
        .select()
        .from(schema.problemRecords)
        .orderBy(asc(schema.problemRecords.id));

      // Pool-task descriptions live in a column the Drizzle schema no
      // longer declares; read them raw so no stored text is lost.
      const poolDescriptions = new Map<number, string | null>();
      try {
        const rows = (await db.all(
          sql`SELECT id, description FROM task_pool`,
        )) as Array<{ id: number; description: string | null }>;
        for (const r of rows) poolDescriptions.set(r.id, r.description);
      } catch {
        // Column absent on very old databases: descriptions stay null.
      }

      // Child keys: romaji for known names, child-<id> otherwise,
      // deduplicated.
      const childKeyById = new Map<number, string>();
      const usedChildKeys = new Set<string>();
      for (const c of childRows) {
        let key = CHILD_KEY_BY_NAME[c.name] ?? `child-${c.id}`;
        if (usedChildKeys.has(key)) key = `${key}-${c.id}`;
        usedChildKeys.add(key);
        childKeyById.set(c.id, key);
      }
      const childKey = (id: number) => childKeyById.get(id) ?? `child-${id}`;
      const poolKey = (id: number) => `pool-${id}`;

      const statusLabel = (s: "pending" | "approved") =>
        s === "approved" ? "承認済み" : "承認待ち";

      // --- children / child_settings / app_settings -------------------
      const childrenOut: Record<string, unknown>[] = [];
      const childSettingsOut: Record<string, unknown>[] = [];
      childRows.forEach((c, i) => {
        childrenOut.push({
          key: childKey(c.id),
          name: c.name,
          theme: { color: c.themeColor, character: c.character },
          sort_order: i,
        });
      });
      for (const c of childRows) {
        const s = await loadSettings(db, c.id);
        childSettingsOut.push({
          child_key: childKey(c.id),
          study_rate_minutes: s.studyMinutesPerPoint,
          study_rate_points: 1,
          speed_bonus_tiers: parseTiers(s.speedBonusTiers),
          handwriting_threshold: s.neatThreshold,
          subject_complete_bonus: s.subjectCompleteBonusPoints,
          day_complete_bonus: s.allCompleteBonusPoints,
          weekday_bonus: {
            percent: s.weekdayBonusPercent,
            deadline: s.weekdayBonusDeadline,
          },
          weekend_bonus: {
            percent: s.weekendBonusPercent,
            deadline: s.weekendBonusDeadline,
          },
          juku_weekdays: parseJukuSchedule(s.jukuSchedule),
          exchange_minutes_per_point: s.pointsPerGameMinute,
          quiz_bonus_rules: parseQuizRules(s.quizBonusRules),
          hensachi_bonus_rules: parseHensachiRules(s.hensachiBonusRules),
          extension_surcharge_percent: s.extensionSurchargePercent,
          weekday_morning_extension_surcharge_percent:
            s.weekdayMorningExtensionSurchargePercent,
          morning_window: {
            start_hour: s.morningStartHour,
            end_hour: s.morningEndHour,
          },
        });
      }
      const appSettingsOut: Record<string, unknown>[] = [
        {
          key: "parent_pin_set",
          value: JSON.stringify((await familyPin(db)) != null),
        },
      ];

      // --- task_pool ---------------------------------------------------
      const taskPoolOut: Record<string, unknown>[] = poolRows.map((t) => ({
        key: poolKey(t.id),
        child_key: childKey(t.childId),
        subject: t.subject,
        category: t.unitName,
        title: t.title,
        detail: rangeDetail(t),
        deadline: t.dueDate,
        comment: poolDescriptions.get(t.id) ?? null,
      }));

      // --- classify study sessions -------------------------------------
      const sessionById = new Map(sessionRows.map((s) => [s.id, s]));
      const taskBySessionId = new Map<number, (typeof taskRows)[number]>();
      for (const t of taskRows) {
        if (t.sessionId != null) taskBySessionId.set(t.sessionId, t);
      }
      const isMock = (s: (typeof sessionRows)[number]) => s.hensachi != null;
      const isQuiz = (s: (typeof sessionRows)[number]) =>
        s.unitName === "小テスト" || s.quizScore != null;
      const problemsBySession = new Map<
        number,
        Array<{ label: string; attempts: number; outcome: string }>
      >();
      for (const p of problemRows) {
        const list = problemsBySession.get(p.sessionId) ?? [];
        list.push({
          label: p.label,
          attempts: p.attempts,
          outcome: p.outcome,
        });
        problemsBySession.set(p.sessionId, list);
      }

      // --- point ledger (derived) ---------------------------------------
      type LedgerDraft = {
        childId: number;
        kind: string;
        points: number;
        refType: string | null;
        refKey: string | null;
        memo: string;
        occurredAt: Date;
        seq: number;
        // The source row's id (session / grant / redemption), used to
        // hand the assigned led-<n> key back to the record tables.
        sourceKind: "session" | "grant" | "redemption";
        sourceId: number;
      };
      const drafts: LedgerDraft[] = [];
      let seq = 0;
      // Source row id -> its ledger entry key (led-<n>), filled once
      // the drafts are sorted and numbered.
      const ledgerKeyBySessionId = new Map<number, string>();
      const ledgerKeyByRedemptionId = new Map<number, string>();

      const sessionMemo = (s: (typeof sessionRows)[number]) => {
        const task = taskBySessionId.get(s.id);
        const parts: string[] = [];
        if (task) parts.push(task.title);
        else {
          parts.push(s.subject);
          if (s.unitName && s.unitName !== "小テスト" && s.unitName !== "模試")
            parts.push(s.unitName);
          const d = rangeDetail(s);
          if (d) parts.push(d);
        }
        if (s.quizScore != null) parts.push(`小テスト${s.quizScore}点`);
        if (s.hensachi != null) parts.push(`偏差値${s.hensachi}`);
        return parts.join(" ");
      };

      for (const s of sessionRows) {
        const task = taskBySessionId.get(s.id);
        let kind: string;
        let refType: string;
        let refKey: string;
        if (task) {
          kind = "タスク完了";
          refType = "today_tasks";
          refKey = `task-${task.id}`;
        } else if (isMock(s)) {
          kind = "模試";
          refType = "mock_exams";
          refKey = `mock-${s.id}`;
        } else if (isQuiz(s)) {
          kind = "小テスト";
          refType = "mini_tests";
          refKey = `test-${s.id}`;
        } else {
          kind = "自習";
          refType = "self_study_records";
          refKey = `study-${s.id}`;
        }
        drafts.push({
          childId: s.childId,
          kind,
          points: s.points,
          refType,
          refKey,
          memo: sessionMemo(s),
          occurredAt: s.completedAt ?? s.createdAt,
          seq: seq++,
          sourceKind: "session",
          sourceId: s.id,
        });
      }
      for (const g of grantRows) {
        const kind =
          g.kind === "subject"
            ? "教科コンプリートボーナス"
            : g.kind === "all_day"
              ? "全タスク完了ボーナス"
              : "字のていねいさボーナス";
        const memo =
          g.kind === "handwriting"
            ? `${g.subject ?? ""} 平均${g.handwritingAvg ?? ""}点`
            : (g.subject ?? "");
        drafts.push({
          childId: g.childId,
          kind,
          points: g.points,
          refType: "bonus_grants",
          refKey: `bonus-${g.id}`,
          memo,
          occurredAt: g.createdAt,
          seq: seq++,
          sourceKind: "grant",
          sourceId: g.id,
        });
      }
      // Match each redemption to the ended play session that produced
      // it (same child, same start day, same charge; consumed in
      // order) so play_sessions rows can point at their ledger entry.
      const unmatchedPlays = playRows.filter((p) => p.status === "ended");
      const playKeyByRedemptionId = new Map<number, string>();
      for (const r of redemptionRows) {
        const day = r.localDate ?? jstCompletionParts(r.createdAt).date;
        const idx = unmatchedPlays.findIndex(
          (p) =>
            p.childId === r.childId &&
            p.localDate === day &&
            p.pointsSpent === r.pointsSpent,
        );
        if (idx >= 0) {
          const [p] = unmatchedPlays.splice(idx, 1);
          if (p) playKeyByRedemptionId.set(r.id, `play-${p.id}`);
        }
        drafts.push({
          childId: r.childId,
          kind: "Robloxであそぶ",
          points: -r.pointsSpent,
          refType: playKeyByRedemptionId.has(r.id) ? "play_sessions" : null,
          refKey: playKeyByRedemptionId.get(r.id) ?? null,
          memo: `${r.gameMinutes}分`,
          occurredAt: r.createdAt,
          seq: seq++,
          sourceKind: "redemption",
          sourceId: r.id,
        });
      }
      drafts.sort(
        (a, b) =>
          a.occurredAt.getTime() - b.occurredAt.getTime() || a.seq - b.seq,
      );
      const pointLedgerOut: Record<string, unknown>[] = drafts.map(
        (d, i) => {
          const key = `led-${i + 1}`;
          if (d.sourceKind === "session")
            ledgerKeyBySessionId.set(d.sourceId, key);
          if (d.sourceKind === "redemption")
            ledgerKeyByRedemptionId.set(d.sourceId, key);
          return {
            key,
            child_key: childKey(d.childId),
            kind: d.kind,
            points: d.points,
            ref_type: d.refType,
            ref_key: d.refKey,
            memo: d.memo,
            occurred_at: jstIso(d.occurredAt),
          };
        },
      );
      const ledgerKeyByPlayId = new Map<number, string>();
      for (const [rid, playKey] of playKeyByRedemptionId) {
        const lk = ledgerKeyByRedemptionId.get(rid);
        const pid = Number(playKey.split("-")[1]);
        if (lk && Number.isFinite(pid)) ledgerKeyByPlayId.set(pid, lk);
      }

      // --- today_tasks (all day-list items, all days) -------------------
      const todayTasksOut: Record<string, unknown>[] = taskRows.map((t) => {
        const sess =
          t.sessionId != null ? sessionById.get(t.sessionId) : undefined;
        return {
          key: `task-${t.id}`,
          child_key: childKey(t.childId),
          date: t.localDate,
          pool_key: t.poolId != null ? poolKey(t.poolId) : null,
          title: t.title,
          subject: t.subject,
          category: t.unitName,
          detail: rangeDetail(t),
          status:
            t.status === "done"
              ? "完了"
              : t.approvalStatus === "pending"
                ? "承認待ち"
                : "未完了",
          target_minutes: t.minutes,
          completed_at:
            t.status === "done" && sess
              ? jstIso(sess.completedAt ?? sess.createdAt)
              : null,
          approved_at: null,
          photo_path: sess?.proofPhotoBlobKey ?? null,
          deadline: t.dueDate,
          is_auto: t.isAuto === 1,
        };
      });

      // --- record tables split out of study sessions --------------------
      const selfStudyOut: Record<string, unknown>[] = [];
      const miniTestsOut: Record<string, unknown>[] = [];
      const mockExamsOut: Record<string, unknown>[] = [];
      for (const s of sessionRows) {
        const base = {
          child_key: childKey(s.childId),
          date: s.localDate,
        };
        if (isMock(s)) {
          mockExamsOut.push({
            key: `mock-${s.id}`,
            ...base,
            exam_name: null,
            subject: s.subject,
            deviation: s.hensachi,
            bonus_points: s.hensachiBonusPoints,
            source_path: s.hensachiReportBlobKey,
            photo_path: s.proofPhotoBlobKey,
            status: statusLabel(s.status),
            ledger_key: ledgerKeyBySessionId.get(s.id) ?? null,
          });
        }
        if (isQuiz(s)) {
          miniTestsOut.push({
            key: `test-${s.id}`,
            ...base,
            subject: s.subject,
            score: s.quizScore,
            max_score: 100,
            photo_path: s.proofPhotoBlobKey,
            status: statusLabel(s.status),
            points: s.quizBonusPoints,
            ledger_key: ledgerKeyBySessionId.get(s.id) ?? null,
          });
        }
        if (!taskBySessionId.has(s.id) && !isMock(s) && !isQuiz(s)) {
          selfStudyOut.push({
            key: `study-${s.id}`,
            ...base,
            subject: s.subject,
            category: s.unitName,
            detail: rangeDetail(s),
            minutes: s.minutes,
            points: s.points,
            status: statusLabel(s.status),
            target_minutes: s.targetMinutes,
            photo_path: s.proofPhotoBlobKey,
            handwriting_score: s.handwritingScore,
            handwriting_comment: s.handwritingComment,
            problems: problemsBySession.get(s.id) ?? [],
            completed_at: jstIso(s.completedAt ?? s.createdAt),
            ledger_key: ledgerKeyBySessionId.get(s.id) ?? null,
          });
        }
      }
      // Task-born sessions keep their full record on the task row's
      // ledger entry; sessions that are both quiz and mock appear in
      // both record tables above by design.

      // --- play_sessions -------------------------------------------------
      const playSessionsOut: Record<string, unknown>[] = playRows.map(
        (p) => ({
          key: `play-${p.id}`,
          child_key: childKey(p.childId),
          started_at: jstIso(p.startedAt),
          ended_at: p.endedAt ? jstIso(p.endedAt) : null,
          points_spent: p.pointsSpent,
          status: p.status === "ended" ? "終了" : "プレイ中",
          date: p.localDate,
          initial_minutes: p.initialMinutes,
          added_minutes: p.addedMinutes,
          penalty_points: p.penaltyPoints,
          surcharge_percent: p.surchargePercent,
          ledger_key: ledgerKeyByPlayId.get(p.id) ?? null,
        }),
      );

      const data: Record<string, Record<string, unknown>[]> = {
        children: childrenOut,
        child_settings: childSettingsOut,
        app_settings: appSettingsOut,
        task_pool: taskPoolOut,
        today_tasks: todayTasksOut,
        point_ledger: pointLedgerOut,
        self_study_records: selfStudyOut,
        mini_tests: miniTestsOut,
        mock_exams: mockExamsOut,
        play_sessions: playSessionsOut,
      };
      const json = JSON.stringify(data, null, 2);
      // Validate the document parses before handing it over.
      JSON.parse(json);
      const counts: Record<string, number> = {};
      for (const [k, v] of Object.entries(data)) counts[k] = v.length;
      return { filename: "minna-benkyo-points-export.json", json, counts };
    },
  }),
} satisfies ActionsModule;
