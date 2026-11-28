// Drizzle schema for みんなの勉強ポイント (multi-child).
//
// Each child has their own settings row (exchange rates and bonus
// rules can differ per child); the parent PIN is a family PIN kept in
// sync across all settings rows. Study sessions are logged by the
// child and stay "pending" until a parent approves them; only approved
// sessions count toward that child's point balance. Redemptions spend
// approved points on Roblox minutes and likewise require the parent
// PIN when one is set. Every activity row carries a child_id; rows
// from before the multi-child migration belong to child 1.

import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const children = sqliteTable("children", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  // Per-child background theme color (one of pink / blue / green /
  // yellow / purple). The whole app re-tints to the displayed child's
  // color. New children default to pink for the first child and blue
  // for the second (assigned in addChild).
  themeColor: text("theme_color", {
    enum: ["pink", "blue", "green", "yellow", "purple"],
  })
    .notNull()
    .default("pink"),
  // The mascot character that represents this child across the app:
  // "kirby" is the round pink mascot; "noa" is カラピチのノア (a
  // pink twin-tail girl mascot with her own palette, which takes
  // over the background theme while she is the character). Parents
  // switch it in 子どもの管理.
  character: text("character", { enum: ["kirby", "noa"] })
    .notNull()
    .default("kirby"),
  // Legacy: which of the four hand-drawn candidate designs the
  // ノア mascot used. The user rejected all four candidates
  // (2026-11-28: 「どれも嫌だ。送った画像そっくりにして」) and the
  // mascot is now the picture the user sent, so this column is no
  // longer read or written by the UI; it stays for old rows.
  noaVariant: text("noa_variant", { enum: ["a", "b", "c", "d"] })
    .notNull()
    .default("a"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const settings = sqliteTable("settings", {
  id: integer("id").primaryKey(),
  // The child this settings row belongs to.
  childId: integer("child_id").notNull().default(1),
  // Study minutes needed to earn 1 point.
  studyMinutesPerPoint: integer("study_minutes_per_point").notNull().default(10),
  // Points needed to buy 1 minute of game time.
  pointsPerGameMinute: integer("points_per_game_minute").notNull().default(1),
  // Optional 4-digit parent PIN; null means parent actions need no PIN.
  parentPin: text("parent_pin"),
  // Day-type bonus percents: applied to the base points of a session
  // depending on whether its study day is a weekday or a Saturday /
  // Sunday / Japanese national holiday. 0 = no bonus.
  weekdayBonusPercent: integer("weekday_bonus_percent").notNull().default(0),
  weekendBonusPercent: integer("weekend_bonus_percent").notNull().default(0),
  // Optional "HH:MM" deadline for each day-type bonus: the bonus only
  // applies when the study was completed by that time of day (judged
  // by the child's completion time, never the approval time). Null =
  // no time condition.
  weekdayBonusDeadline: text("weekday_bonus_deadline"),
  weekendBonusDeadline: text("weekend_bonus_deadline"),
  // Speed-bonus tiers as JSON: [{thresholdMinutes, bonusPercent}]. The
  // child sets their own target time when logging; finishing at least
  // N minutes early adds P% of the base points. "[]" = off.
  speedBonusTiers: text("speed_bonus_tiers").notNull().default("[]"),
  // The app's handwriting score (0-100) at or above this counts as neat.
  neatThreshold: integer("neat_threshold").notNull().default(70),
  // Quiz-bonus rules as JSON: [{subject, minScore, bonusPoints}], e.g.
  // a 国語 quiz score of 80+ adds 2 points. Per-subject; "[]" = off.
  quizBonusRules: text("quiz_bonus_rules").notNull().default("[]"),
  // Mock-exam deviation (偏差値) bonus rules as JSON:
  // [{subject, minDeviation, bonusPoints}]. Per-subject; "[]" = off.
  hensachiBonusRules: text("hensachi_bonus_rules").notNull().default("[]"),
  // Play-timer extension surcharge: extending play (a manual add of 5+
  // minutes, or auto-extension past the purchased time) costs this
  // percent extra. Locked onto each play session when it starts.
  extensionSurchargePercent: integer("extension_surcharge_percent")
    .notNull()
    .default(20),
  // Optional higher extension surcharge for sessions started on a
  // weekday morning (see the morning window below); null = same as the
  // normal surcharge.
  weekdayMorningExtensionSurchargePercent: integer(
    "weekday_morning_extension_surcharge_percent",
  ),
  // Weekday-morning window [startHour, endHour) for the frame above.
  morningStartHour: integer("morning_start_hour").notNull().default(5),
  morningEndHour: integer("morning_end_hour").notNull().default(9),
  // Completion bonuses: flat points granted once per subject when all
  // of a day's tasks in that subject are finished and approved, and
  // flat points granted for the next day when a whole day's tasks were
  // finished and approved. 0 = off. See bonus_grants.
  subjectCompleteBonusPoints: integer("subject_complete_bonus_points")
    .notNull()
    .default(10),
  allCompleteBonusPoints: integer("all_complete_bonus_points")
    .notNull()
    .default(15),
  // Juku weekdays per subject as JSON: {subject: [weekday, ...]} with
  // weekday numbers 0=Sunday..6=Saturday. When a pool task is
  // registered without an explicit deadline, its deadline is set
  // automatically to the subject's next juku day (strictly after the
  // registration day). Defaults: 国語 Tue/Thu, 算数 Thu/Sat, 理科 Tue.
  jukuSchedule: text("juku_schedule")
    .notNull()
    .default('{"国語":[2,4],"算数":[4,6],"理科":[2]}'),
});

export const studySessions = sqliteTable("study_sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  childId: integer("child_id").notNull().default(1),
  subject: text("subject").notNull(),
  // The drill / section within the subject the child studied, picked
  // from a per-subject list (国語： 漢字・語句…, 算数: テキスト・総問・
  // 計算…); null on logs without a section. One log can be split into
  // several sessions (parts) that share the subject and unit; each
  // part carries its own minutes plus, depending on the unit, a page /
  // item range (rangeFrom/rangeTo: テキストのページ, 漢字の範囲) or a
  // round number (roundNumber: 総問・計算の第○回).
  unitName: text("unit_name"),
  rangeFrom: integer("range_from"),
  rangeTo: integer("range_to"),
  roundNumber: integer("round_number"),
  minutes: integer("minutes").notNull(),
  points: integer("points").notNull(),
  status: text("status", { enum: ["pending", "approved"] })
    .notNull()
    .default("pending"),
  // The child's local calendar day (YYYY-MM-DD, Asia/Tokyo) the study
  // belongs to, supplied by the client at log time.
  localDate: text("local_date").notNull(),
  // Optional photo of the finished work (notebook / drill page) attached
  // as proof of study; the image bytes live in blob storage, key only here.
  proofPhotoBlobKey: text("proof_photo_blob_key"),
  // Optional target minutes the child set for themselves before
  // studying; finishing in fewer minutes can earn a speed bonus (see
  // settings tiers). bonusPoints holds that bonus; `points` includes it.
  targetMinutes: integer("target_minutes"),
  bonusPoints: integer("bonus_points").notNull().default(0),
  // Points added by the day-type bonus (weekday vs weekend/holiday
  // percent on the base points; 0 when no bonus applied); `points`
  // already includes it.
  dayBonusPoints: integer("day_bonus_points").notNull().default(0),
  // Optional juku quiz/test score (0-100) the child reports with the log.
  quizScore: integer("quiz_score"),
  // Optional mock-exam deviation value (偏差値, one decimal) reported
  // with the log, read from the report PDF/photo by the app or typed in
  // and confirmed by the child.
  hensachi: real("hensachi"),
  // Flat points added because the deviation met a per-subject rule
  // (0 when no rule matched); `points` already includes it.
  hensachiBonusPoints: integer("hensachi_bonus_points").notNull().default(0),
  // Optional mock-exam report PDF attached as evidence; bytes live in
  // blob storage, key only here.
  hensachiReportBlobKey: text("hensachi_report_blob_key"),
  // Flat points added because the quiz score met a per-subject rule
  // (0 when no rule matched); `points` already includes it.
  quizBonusPoints: integer("quiz_bonus_points").notNull().default(0),
  // The app's handwriting-neatness score (0-100) for the proof photo,
  // judged by the vision model at log time; null when there is no photo
  // or scoring has not run / failed.
  handwritingScore: integer("handwriting_score"),
  // Short kid-friendly Japanese comment from the scorer about the writing.
  handwritingComment: text("handwriting_comment"),
  // When the child completed the study (the moment the task was
  // checked done or the self-study-room visit was logged), in
  // Asia/Tokyo terms. The day-type bonus (weekday vs weekend/holiday,
  // and its optional time deadline) is judged by this instant, not by
  // when a parent later approves the session. Null on rows logged
  // before this column existed.
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const redemptions = sqliteTable("redemptions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  childId: integer("child_id").notNull().default(1),
  gameMinutes: integer("game_minutes").notNull(),
  pointsSpent: integer("points_spent").notNull(),
  // The child's local calendar day (YYYY-MM-DD, Asia/Tokyo) of the
  // redemption, supplied by the client; null on rows logged before this
  // column existed (those fall back to the created-at day).
  localDate: text("local_date"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One Roblox play-timer session. Points are charged as time passes:
// elapsed minutes at the normal rate, minutes past the purchased time
// (auto-extension) at the rate plus the session's surcharge percent,
// plus the premium part of manual 5+ minute additions and any
// missed-check penalties. When the session ends, the final charge is
// written as one redemptions row so balance/calendar math stays simple;
// while it is active, its spent-so-far is deducted from the balance.
export const playSessions = sqliteTable("play_sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  childId: integer("child_id").notNull().default(1),
  startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
  endedAt: integer("ended_at", { mode: "timestamp_ms" }),
  status: text("status", { enum: ["active", "ended"] })
    .notNull()
    .default("active"),
  initialMinutes: integer("initial_minutes").notNull(),
  addedMinutes: integer("added_minutes").notNull().default(0),
  // Total charged for manual additions, including any surcharge
  // premium; the premium part is addedCost - addedMinutes * rate.
  addedCost: integer("added_cost").notNull().default(0),
  penaltyPoints: integer("penalty_points").notNull().default(0),
  // Extension surcharge percent locked in at session start (the
  // weekday-morning rate when the session starts in that frame).
  surchargePercent: integer("surcharge_percent").notNull().default(0),
  pointsSpent: integer("points_spent").notNull().default(0),
  // Local calendar day the session started (for calendar attribution).
  localDate: text("local_date").notNull(),
});

// The "today's tasks" list for one local day. The child picks items
// for themselves from the task pool (they start as approval-pending
// until a parent approves them); parents can also pick items, which
// start approved. When the child checks a task as done, a pending study session is created from the
// task's subject/minutes (and its section / page range / round, when
// set) and linked here (sessionId), so completion flows into the
// normal approval/points path. The section fields mirror
// study_sessions: unitName is the drill/section within the subject,
// rangeFrom/rangeTo a page or item range, roundNumber the round.
export const dailyTasks = sqliteTable("daily_tasks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  childId: integer("child_id").notNull().default(1),
  localDate: text("local_date").notNull(),
  title: text("title").notNull(),
  subject: text("subject").notNull(),
  unitName: text("unit_name"),
  rangeFrom: integer("range_from"),
  rangeTo: integer("range_to"),
  roundNumber: integer("round_number"),
  minutes: integer("minutes").notNull(),
  status: text("status", { enum: ["open", "done"] })
    .notNull()
    .default("open"),
  // How the item got onto the day's list: a task the child picks for
  // themselves starts "pending" until a parent approves it; items a
  // parent picks, automatic items and carry-overs start "approved".
  // Only approved items can be completed.
  approvalStatus: text("approval_status", {
    enum: ["pending", "approved"],
  })
    .notNull()
    .default("approved"),
  // 1 when the item was put on the list automatically (a problem that
  // was not finished in a study log), 0 for parent-entered items and
  // for items carried over to the next day by the child's choice.
  isAuto: integer("is_auto").notNull().default(0),
  // The registered pool task this day's item was picked from (null for
  // auto-generated items), and its optional deadline (YYYY-MM-DD).
  poolId: integer("pool_id"),
  dueDate: text("due_date"),
  sessionId: integer("session_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Completion bonus grants, credited straight into the balance (they
// are not study sessions and need no approval of their own — they are
// evaluated when a study session is approved). kind "subject": all of
// localDate's tasks in `subject` were finished and approved, credited
// on localDate. kind "all_day": the previous day's tasks were all
// finished and approved, credited on localDate (the next day). kind
// "handwriting": granted together with a subject completion — the
// average handwriting score of that day's approved sessions in the
// subject, divided by 10 and rounded, as points; handwritingAvg holds
// the average (one decimal) for display. At most one row per
// child/date/kind/subject; the granting code checks first.
export const bonusGrants = sqliteTable("bonus_grants", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  childId: integer("child_id").notNull().default(1),
  localDate: text("local_date").notNull(),
  kind: text("kind", { enum: ["subject", "all_day", "handwriting"] }).notNull(),
  subject: text("subject"),
  points: integer("points").notNull(),
  handwritingAvg: real("handwriting_avg"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Registered tasks the parent prepares once. Each day, items are
// picked from this pool into that day's list (daily_tasks) instead of
// being typed from scratch. A pool item can carry an optional deadline
// and, like a study log, an optional section within the subject
// (unitName) with a page/item range (rangeFrom/rangeTo) or a round
// number (roundNumber); picking copies them onto the day's item.
export const taskPool = sqliteTable("task_pool", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  childId: integer("child_id").notNull().default(1),
  title: text("title").notNull(),
  subject: text("subject").notNull(),
  unitName: text("unit_name"),
  rangeFrom: integer("range_from"),
  rangeTo: integer("range_to"),
  roundNumber: integer("round_number"),
  minutes: integer("minutes").notNull(),
  dueDate: text("due_date"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
// Per-problem records attached to a study session: how many attempts
// each problem took and how it ended. outcome: "done" (solved, finished),
// "carry" (solved for today but repeats tomorrow), "unsolved" (not
// solved yet). "carry" and "unsolved" problems are automatically put on
// the next day's task list.
export const problemRecords = sqliteTable("problem_records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  childId: integer("child_id").notNull().default(1),
  sessionId: integer("session_id").notNull(),
  localDate: text("local_date").notNull(),
  subject: text("subject").notNull(),
  label: text("label").notNull(),
  attempts: integer("attempts").notNull(),
  outcome: text("outcome", { enum: ["done", "carry", "unsolved"] }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

