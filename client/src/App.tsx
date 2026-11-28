import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
SafeAreaTopScrim,
fileToBase64,
setFailureNoticeText,
} from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import { PdfViewer } from "@hatch/space-sdk/pdf";
import { dayKindOf } from "./holidays";
import noaPhoto from "./assets/noa.png";
import type { Actions } from "../../server/src/actions";

setFailureNoticeText((_error, message) => message);

const FIELDS = actionFields<typeof Actions>();

type State = ApiResponse<typeof api, "getState">;
type Session = State["sessions"][number];
type ChildSummary = ApiResponse<typeof api, "listChildren">["children"][number];
type ChildThemeColor = ChildSummary["theme_color"];
type ChildCharacter = ChildSummary["character"];

// Mascot characters a child can be represented by, picked per child
// in 子どもの管理: the round pink mascot, or カラピチのノア (a pink
// twin-tail girl mascot; her palette in theme.css takes over while a
// "noa" child is displayed).
const CHILD_CHARACTERS: { value: ChildCharacter; label: string }[] = [
  { value: "kirby", label: "ピンクのマスコット" },
  { value: "noa", label: "カラピチのノア" },
];

// The displayed child's character, provided at the app root so every
// mascot spot (HUD, section titles, parent headings…) follows it.
const CharacterContext = createContext<ChildCharacter>("kirby");

// Per-child background theme colors the parent can pick from in
// 子どもの管理. `swatch` is the color chip shown in the picker; the
// actual palette lives in theme.css under [data-child-theme="..."].
const CHILD_THEME_COLORS: {
  value: ChildThemeColor;
  label: string;
  swatch: string;
}[] = [
  { value: "pink", label: "ピンク", swatch: "#ff8fb8" },
  { value: "blue", label: "水色", swatch: "#82c8f7" },
  { value: "green", label: "みどり", swatch: "#7ed6ab" },
  { value: "yellow", label: "きいろ", swatch: "#ffc94d" },
  { value: "purple", label: "むらさき", swatch: "#b79ffa" },
];

// Children are capped at 2 for now (user request 2026-11-28).
const MAX_CHILDREN = 2;

const CHILD_STORAGE_KEY = "benkyou-points-child-id";

function storedChildId(): number | null {
  try {
    const v = window.localStorage.getItem(CHILD_STORAGE_KEY);
    const n = v ? Number(v) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

const SUBJECTS = ["国語", "算数", "理科", "宿題", "その他"] as const;

// Per-subject colors: tasks and subject displays get a soft tint of
// their subject's color as the background （国語=pastel red, 算数=light
// blue, 理科=pastel green, 宿題=yellow). Subjects not listed keep the
// plain surface color. 国語 uses a pastel red at a stronger mix so the
// soft color still reads against the white cards (user request
// 2026-11-28: pastel for 国語, light blue （水色） for 算数）. 理科 is a
// bright pastel green at a strong mix: a deeper green at a low mix
// read as dull / greyish over the pink surfaces (user request
// 2026-11-28: pastel, not くすみ）.
const SUBJECT_COLORS: Record<string, { color: string; mix: number }> = {
  国語: { color: "#fca5a5", mix: 50 },
  算数: { color: "#38bdf8", mix: 35 },
  理科: { color: "#86efac", mix: 55 },
  宿題: { color: "#eab308", mix: 16 },
};

function subjectTint(
  subject: string,
  baseVar: string = "var(--surface)",
): CSSProperties | undefined {
  const entry = SUBJECT_COLORS[subject];
  if (!entry) return undefined;
  return {
    backgroundColor: `color-mix(in srgb, ${entry.color} ${entry.mix}%, ${baseVar})`,
  };
}

// The drills / sections within a subject that the child picks when
// logging (the family's juku homework structure). Subjects not listed
// here have no sections.
const SUBJECT_UNITS: Record<string, string[]> = {
  国語: ["復テ直し", "漢字", "語句", "基本", "知識", "その他"],
  算数: ["復テ直し", "テキスト", "総問", "計算", "その他"],
  理科: ["復テ直し", "テキスト", "その他"],
};

// What extra a section asks for when logging: テキスト is tracked by
// page range, 漢字 by the portion range studied (it is often split
// across sittings), and 総問・計算 by which round it was (they can
// come in two rounds).
type UnitKind = "pages" | "range" | "round" | null;

function unitKind(unit: string): UnitKind {
  if (unit === "テキスト") return "pages";
  if (unit === "漢字") return "range";
  if (unit === "総問" || unit === "計算") return "round";
  return null;
}

type UnitFields = {
  unit_name: string | null;
  range_from: number | null;
  range_to: number | null;
  round_number: number | null;
};

// Display label for a session's section, e.g. "漢字 5〜12",
// "テキスト p.120〜125", "計算 第2回". Null when no section was logged.
function sessionUnitLabel(s: UnitFields): string | null {
  if (!s.unit_name) return null;
  let label = s.unit_name;
  if (s.round_number != null) label += ` 第${s.round_number}回`;
  if (s.range_from != null || s.range_to != null) {
    const from = s.range_from != null ? String(s.range_from) : "";
    const to = s.range_to != null ? String(s.range_to) : "";
    label += s.unit_name === "テキスト" ? ` p.${from}〜${to}` : ` ${from}〜${to}`;
  }
  return label;
}

// True when a task's title already is the auto-generated name
// (subject + section, e.g. "国語 漢字" or "算数 総問 第98回"), so
// rendering the subject/section again underneath would just repeat
// the same words on a second line.
function titleHasUnit(
  t: { title: string; subject: string } & UnitFields,
): boolean {
  const unit = sessionUnitLabel(t);
  return t.title === (unit ? `${t.subject} ${unit}` : t.subject);
}

// The big heading for a task: the standard "subject section" name
// (e.g. "算数 テキスト p.134〜135"). A task's title is the
// auto-generated name unless the parent/child typed a free-text
// comment (e.g. "◎のみ"); in that case the heading is built from
// the subject/section and the comment moves to the small text
// underneath (see taskComment).
function taskHeadline(
  t: { title: string; subject: string } & UnitFields,
): string {
  if (titleHasUnit(t)) return t.title;
  const unit = sessionUnitLabel(t);
  return unit ? `${t.subject} ${unit}` : t.subject;
}

// The free-text comment on a task — its title when the title is not
// the auto-generated name — shown in the small text under the
// heading. Null when the task has no comment.
function taskComment(
  t: { title: string; subject: string } & UnitFields,
): string | null {
  return titleHasUnit(t) ? null : t.title;
}

// Total planned minutes for a day's task list, overall and per
// subject (subjects in the fixed priority order, zero totals omitted).
function taskTimeTotals(
  tasks: { subject: string; minutes: number }[],
): { total: number; perSubject: { subject: string; minutes: number }[] } {
  const total = tasks.reduce((sum, t) => sum + t.minutes, 0);
  const perSubject = SUBJECTS.map((subject) => ({
    subject,
    minutes: tasks
      .filter((t) => t.subject === subject)
      .reduce((sum, t) => sum + t.minutes, 0),
  })).filter((x) => x.minutes > 0);
  return { total, perSubject };
}

// Inline editor for a day-list item's planned minutes: the time is set
// on the day's list, not at pool registration. Commits on blur (or
// Enter) when the value is a valid change; an invalid entry snaps back.
function TaskMinutesInput({
  taskId,
  title,
  minutes,
  onCommit,
  inputClassName,
}: {
  taskId: number;
  title: string;
  minutes: number;
  onCommit: (id: number, minutes: number) => void;
  inputClassName: string;
}) {
  return (
    <label className="inline-flex items-center gap-1">
      <input
        {...FIELDS.updateDailyTaskMinutes.minutes}
        key={minutes}
        type="number"
        inputMode="numeric"
        aria-label={`${title}の時間（分）`}
        defaultValue={minutes}
        onBlur={(e) => {
          const v = e.target.valueAsNumber;
          if (Number.isFinite(v) && v >= 1 && v <= 600) {
            const next = Math.floor(v);
            if (next !== minutes) onCommit(taskId, next);
          } else {
            e.target.value = String(minutes);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        className={`w-16 px-2 py-1 text-center text-base font-extrabold tabular-nums outline-none ${inputClassName}`}
      />
      <span className="text-sm font-bold">分</span>
    </label>
  );
}

const GAME_PRESETS = [1, 5, 10, 15, 20, 30, 45, 60];
// Self-study-room visits are logged in 30-minute units: two preset
// buttons (30 / 60 minutes) plus a free-entry field for other times.
const ROOM_MINUTE_PRESETS = [30, 60];

type QuizRule = State["quizBonusRules"][number];

type HensachiRule = State["hensachiBonusRules"][number];

// Mirrors the server's quiz-bonus rule: for the subject, the highest
// threshold the score meets wins.
function previewQuizBonus(
  subject: string,
  quizScore: number | null,
  rules: QuizRule[],
): { bonus: number; rule: QuizRule | null } {
  if (quizScore == null || !Number.isFinite(quizScore)) {
    return { bonus: 0, rule: null };
  }
  const rule =
    rules
      .filter((r) => r.subject === subject && quizScore >= r.minScore)
      .sort((a, b) => b.minScore - a.minScore || b.bonusPoints - a.bonusPoints)[0] ??
    null;
  return { bonus: rule ? rule.bonusPoints : 0, rule };
}

// Mirrors the server's deviation-bonus rule: for the subject, the
// highest deviation threshold the value meets wins.
function previewHensachiBonus(
  subject: string,
  deviation: number | null,
  rules: HensachiRule[],
): { bonus: number; rule: HensachiRule | null } {
  if (deviation == null || !Number.isFinite(deviation)) {
    return { bonus: 0, rule: null };
  }
  const rule =
    rules
      .filter((r) => r.subject === subject && deviation >= r.minDeviation)
      .sort(
        (a, b) =>
          b.minDeviation - a.minDeviation || b.bonusPoints - a.bonusPoints,
      )[0] ?? null;
  return { bonus: rule ? rule.bonusPoints : 0, rule };
}

function dueInfo(
  dueDate: string,
  today: string,
): { text: string; overdue: boolean } {
  const diff = Math.round(
    (new Date(`${dueDate}T00:00:00`).getTime() -
      new Date(`${today}T00:00:00`).getTime()) /
      86400000,
  );
  if (diff < 0) return { text: `期限 ${-diff}日過ぎ`, overdue: true };
  if (diff === 0) return { text: "期限 今日まで", overdue: true };
  if (diff === 1) return { text: "期限 明日まで", overdue: false };
  return { text: `期限 あと${diff}日`, overdue: false };
}

// Weekday labels by JS day number (0=Sunday..6=Saturday).
const WEEKDAY_LABELS = ["日", "月", "火", "水", "木", "金", "土"];

// The subject's next juku day strictly after `fromKey` (YYYY-MM-DD),
// mirroring the server's nextJukuDate so the registration form can
// preview the auto-set deadline; null when no weekdays are set.
function nextJukuDateKey(fromKey: string, weekdays: number[]): string | null {
  if (weekdays.length === 0) return null;
  const set = new Set(weekdays);
  const d = new Date(`${fromKey}T00:00:00`);
  for (let i = 0; i < 7; i++) {
    d.setDate(d.getDate() + 1);
    if (set.has(d.getDay())) {
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }
  }
  return null;
}

function formatMonthDay(key: string): string {
  const d = new Date(`${key}T00:00:00`);
  return `${d.getMonth() + 1}月${d.getDate()}日（${WEEKDAY_LABELS[d.getDay()]}）`;
}

// Month and day only, for deadline displays (user request 2026-11-28:
// deadlines are shown as month/day, not the full year-month-day date).
function formatMonthDayOnly(key: string): string {
  const d = new Date(`${key}T00:00:00`);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}
// Mirrors the server's day-type bonus so the child can see, before
// logging, how many bonus points today's kind of day adds.
function previewDayBonus(
  minutes: number,
  minutesPerPoint: number,
  percent: number,
): { base: number; bonus: number } {
  const base = Number.isFinite(minutes)
    ? Math.floor(minutes / minutesPerPoint)
    : 0;
  const bonus = percent > 0 && base > 0 ? Math.floor((base * percent) / 100) : 0;
  return { base, bonus };
}

function HandwritingBadge({
  score,
  threshold,
}: {
  score: number;
  threshold: number;
}) {
  const neat = score >= threshold;
  return (
    <span
      className={`inline-block rounded-full px-2 py-0.5 text-xs font-extrabold ${
        neat
          ? "bg-[var(--mint)] text-[#07304a]"
          : "bg-[var(--surface-2)] text-[var(--gold-text)]"
      }`}
    >
      字のスコア {score}点{neat ? "（ていねい！）" : ""}
    </span>
  );
}

function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;
}

function localTimeNow(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function localKeyFromIso(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;
}

function formatDay(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00`);
  const today = localToday();
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const yKey = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
  if (isoDate === today) return "今日";
  if (isoDate === yKey) return "昨日";
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function StarIcon({
  size = 22,
  className = "",
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      <path
        d="M12 1.8l3.1 6.9 7.5.7-5.6 5 1.6 7.4L12 18l-6.6 3.8L7 14.4 1.4 9.4l7.5-.7z"
        fill="var(--star)"
        stroke="#e8930c"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CameraIcon({ size = 22 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
      <circle cx="12" cy="13" r="4" />
    </svg>
  );
}

// Equipment the mascot can wear / hold, so different places show
// different get-ups: a book for 国語, a pencil for 算数, a flask for
// 理科, a cap for 宿題, glasses for その他, and a crown to celebrate
// a completion (user request 2026-11-28).
type MascotEquip =
  | "none"
  | "pencil"
  | "book"
  | "hat"
  | "flask"
  | "glasses"
  | "crown";

function subjectEquip(subject: string): MascotEquip {
  switch (subject) {
    case "国語":
      return "book";
    case "算数":
      return "pencil";
    case "理科":
      return "flask";
    case "宿題":
      return "hat";
    case "その他":
      return "glasses";
    default:
      return "none";
  }
}

// Hand-drawn pink mascot (original SVG artwork in the Kirby style:
// round pink body, red feet, rosy cheeks, tall blue eyes). Variants:
// "star" holds a warp star up, "happy" beams with closed arc eyes,
// "sleep" dozes with Zzz marks. The `equip` prop adds study gear
// (see MascotEquip / subjectEquip).
function KirbyMascot({
  size = 92,
  variant = "normal",
  animate = true,
  equip = "none",
}: {
  size?: number;
  variant?: "normal" | "star" | "happy" | "sleep";
  animate?: boolean;
  equip?: MascotEquip;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 120 120"
      role="img"
      aria-label="ピンクのマスコット"
      className={`shrink-0 ${animate ? "bob" : ""}`}
    >
      <ellipse
        cx="36"
        cy="105"
        rx="18"
        ry="10"
        fill="#f43f5e"
        transform="rotate(-16 36 105)"
      />
      <ellipse
        cx="84"
        cy="105"
        rx="18"
        ry="10"
        fill="#f43f5e"
        transform="rotate(16 84 105)"
      />
      <circle cx="13" cy="64" r="11" fill="#ff9ec4" />
      <circle
        cx="107"
        cy={variant === "star" ? 40 : 56}
        r="11"
        fill="#ff9ec4"
      />
      <circle cx="60" cy="58" r="47" fill="#ffb7d5" />
      {variant === "star" ? (
        <path
          d="M102 2l3.4 7.7 8.4.8-6.3 5.6 1.9 8.2L102 19.8l-7.4 4.5 1.9-8.2-6.3-5.6 8.4-.8z"
          fill="var(--star)"
          stroke="#e8930c"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      ) : null}
      {variant === "sleep" ? (
        <>
          <path
            d="M39 54 Q47 48 55 54"
            fill="none"
            stroke="#1e3a8a"
            strokeWidth="3"
            strokeLinecap="round"
          />
          <path
            d="M65 54 Q73 48 81 54"
            fill="none"
            stroke="#1e3a8a"
            strokeWidth="3"
            strokeLinecap="round"
          />
          <text
            x="88"
            y="30"
            fontSize="17"
            fontWeight="800"
            fill="var(--mint)"
          >
            Z
          </text>
          <text
            x="99"
            y="18"
            fontSize="12"
            fontWeight="800"
            fill="var(--mint)"
          >
            Z
          </text>
        </>
      ) : variant === "happy" ? (
        <>
          <path
            d="M39 55 Q47 45 55 55"
            fill="none"
            stroke="#1e3a8a"
            strokeWidth="3.4"
            strokeLinecap="round"
          />
          <path
            d="M65 55 Q73 45 81 55"
            fill="none"
            stroke="#1e3a8a"
            strokeWidth="3.4"
            strokeLinecap="round"
          />
        </>
      ) : (
        <>
          <ellipse cx="47" cy="52" rx="5.5" ry="11" fill="#1e3a8a" />
          <ellipse cx="73" cy="52" rx="5.5" ry="11" fill="#1e3a8a" />
          <ellipse cx="47" cy="47" rx="2.4" ry="4.6" fill="#ffffff" />
          <ellipse cx="73" cy="47" rx="2.4" ry="4.6" fill="#ffffff" />
          <ellipse cx="47" cy="58" rx="2.6" ry="3.6" fill="#7dd3fc" />
          <ellipse cx="73" cy="58" rx="2.6" ry="3.6" fill="#7dd3fc" />
        </>
      )}
      <ellipse cx="35" cy="69" rx="7.5" ry="4.2" fill="#ff7ba9" opacity="0.85" />
      <ellipse cx="85" cy="69" rx="7.5" ry="4.2" fill="#ff7ba9" opacity="0.85" />
      {variant === "sleep" ? (
        <ellipse cx="60" cy="72" rx="4" ry="5" fill="#9f1239" />
      ) : variant === "happy" ? (
        <path
          d="M50 66 Q60 82 70 66 Q60 71 50 66 Z"
          fill="#9f1239"
          stroke="#7f1d3f"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      ) : (
        <path
          d="M53 68 Q60 78 67 68 Q60 72.5 53 68 Z"
          fill="#9f1239"
          stroke="#7f1d3f"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      )}
      {equip === "pencil" ? (
        <g transform="rotate(18 106 62)">
          <rect x="101" y="25" width="10" height="7" rx="2" fill="#f9a8d4" stroke="#db2777" strokeWidth="1.2" />
          <rect x="101" y="32" width="10" height="4" fill="#d1d5db" />
          <rect x="101" y="36" width="10" height="30" fill="#fbbf24" stroke="#d97706" strokeWidth="1.2" />
          <path d="M101 66 L106 80 L111 66 Z" fill="#fde68a" stroke="#d97706" strokeWidth="1.2" strokeLinejoin="round" />
          <path d="M104 74.5 L106 80 L108 74.5 Z" fill="#374151" />
        </g>
      ) : null}
      {equip === "book" ? (
        <g>
          <rect x="32" y="84" width="56" height="22" rx="3" fill="#38bdf8" stroke="#0369a1" strokeWidth="1.4" />
          <rect x="36" y="87" width="48" height="16" rx="2" fill="#ffffff" />
          <line x1="60" y1="87" x2="60" y2="103" stroke="#bae6fd" strokeWidth="2" />
          <line x1="41" y1="92" x2="55" y2="92" stroke="#cbd5e1" strokeWidth="1.6" />
          <line x1="41" y1="97" x2="55" y2="97" stroke="#cbd5e1" strokeWidth="1.6" />
          <line x1="65" y1="92" x2="79" y2="92" stroke="#cbd5e1" strokeWidth="1.6" />
          <line x1="65" y1="97" x2="79" y2="97" stroke="#cbd5e1" strokeWidth="1.6" />
        </g>
      ) : null}
      {equip === "hat" ? (
        <g>
          <path d="M22 34 Q60 4 98 34 Q60 25 22 34 Z" fill="#facc15" stroke="#ca8a04" strokeWidth="1.4" strokeLinejoin="round" />
          <path d="M84 29 Q107 25 113 34 Q100 41 86 37 Z" fill="#eab308" stroke="#ca8a04" strokeWidth="1.4" strokeLinejoin="round" />
          <circle cx="60" cy="12" r="3.5" fill="#eab308" stroke="#ca8a04" strokeWidth="1.2" />
        </g>
      ) : null}
      {equip === "flask" ? (
        <g>
          <rect x="7" y="40" width="12" height="4" rx="1.5" fill="#bae6fd" stroke="#0284c7" strokeWidth="1.2" />
          <rect x="9" y="44" width="8" height="14" fill="#e0f2fe" stroke="#0284c7" strokeWidth="1.2" />
          <path d="M11 58 L3 84 Q2 90 8 90 L18 90 Q24 90 23 84 L15 58 Z" fill="#e0f2fe" stroke="#0284c7" strokeWidth="1.3" strokeLinejoin="round" />
          <path d="M6.5 78 L19.5 78 L21.3 85 Q22 88.5 18.5 88.5 L7.5 88.5 Q4 88.5 4.7 85 Z" fill="#4cc9f0" opacity="0.85" />
          <circle cx="11" cy="82" r="1.6" fill="#ffffff" />
          <circle cx="16" cy="85" r="1.2" fill="#ffffff" />
        </g>
      ) : null}
      {equip === "glasses" ? (
        <g fill="none" stroke="#374151" strokeWidth="2.6" strokeLinecap="round">
          <circle cx="47" cy="52" r="12" />
          <circle cx="73" cy="52" r="12" />
          <path d="M59 50 Q60 47 61 50" />
          <path d="M35 49 L22 44" />
          <path d="M85 49 L98 44" />
        </g>
      ) : null}
      {equip === "crown" ? (
        <g>
          <path d="M36 18 L44 5 L54 14 L60 3 L66 14 L76 5 L84 18 Q60 25 36 18 Z" fill="var(--star)" stroke="#e8930c" strokeWidth="1.4" strokeLinejoin="round" />
          <circle cx="44" cy="5" r="2.4" fill="#ff5d7e" />
          <circle cx="60" cy="3" r="2.6" fill="#ff5d7e" />
          <circle cx="76" cy="5" r="2.4" fill="#ff5d7e" />
          <circle cx="60" cy="17" r="2.4" fill="#4cc9f0" />
        </g>
      ) : null}
    </svg>
  );
}

// カラピチのノア mascot: the picture the user sent (2026-11-28:
// 「どれも嫌だ。送った画像そっくりにして」 — the hand-drawn SVG
// candidates were all rejected in favour of the sent image itself).
// The image is the user's own upload, cropped out of their
// screenshot into client/src/assets/noa.png: ノア in a starry circle
// on a pink background — pink twin tails with gold checkered
// ribbons and star charms, pink-red eyes, an open smile, a navy
// uniform with a big pink bow. It is shown round-cropped; the
// expression variants and the subject equipment are small overlays
// on top of the photo (a warp star for "star", sparkles for
// "happy", Zzz for "sleep").
type MascotVariant = "normal" | "star" | "happy" | "sleep";

// The warp star held up in the "star" variant.
function NoaWarpStar() {
  return (
    <path
      d="M102 2l3.4 7.7 8.4.8-6.3 5.6 1.9 8.2L102 19.8l-7.4 4.5 1.9-8.2-6.3-5.6 8.4-.8z"
      fill="var(--star)"
      stroke="#e8930c"
      strokeWidth="1.4"
      strokeLinejoin="round"
    />
  );
}

// Subject equipment overlays (pencil / book / cap / flask / glasses /
// crown), drawn over the photo in the same 120x120 coordinate space
// the old SVG mascot used.
function NoaEquip({ equip }: { equip: MascotEquip }) {
  if (equip === "pencil") {
    return (
      <g transform="rotate(18 108 66)">
        <rect x="103" y="29" width="10" height="7" rx="2" fill="#f9a8d4" stroke="#db2777" strokeWidth="1.2" />
        <rect x="103" y="36" width="10" height="4" fill="#d1d5db" />
        <rect x="103" y="40" width="10" height="30" fill="#fbbf24" stroke="#d97706" strokeWidth="1.2" />
        <path d="M103 70 L108 84 L113 70 Z" fill="#fde68a" stroke="#d97706" strokeWidth="1.2" strokeLinejoin="round" />
        <path d="M106 78.5 L108 84 L110 78.5 Z" fill="#374151" />
      </g>
    );
  }
  if (equip === "book") {
    return (
      <g>
        <rect x="32" y="88" width="56" height="22" rx="3" fill="#38bdf8" stroke="#0369a1" strokeWidth="1.4" />
        <rect x="36" y="91" width="48" height="16" rx="2" fill="#ffffff" />
        <line x1="60" y1="91" x2="60" y2="107" stroke="#bae6fd" strokeWidth="2" />
        <line x1="41" y1="96" x2="55" y2="96" stroke="#cbd5e1" strokeWidth="1.6" />
        <line x1="41" y1="101" x2="55" y2="101" stroke="#cbd5e1" strokeWidth="1.6" />
        <line x1="65" y1="96" x2="79" y2="96" stroke="#cbd5e1" strokeWidth="1.6" />
        <line x1="65" y1="101" x2="79" y2="101" stroke="#cbd5e1" strokeWidth="1.6" />
      </g>
    );
  }
  if (equip === "hat") {
    return (
      <g>
        <path d="M26 30 Q60 4 94 30 Q60 21 26 30 Z" fill="#facc15" stroke="#ca8a04" strokeWidth="1.4" strokeLinejoin="round" />
        <path d="M86 25 Q108 21 114 30 Q101 37 88 33 Z" fill="#eab308" stroke="#ca8a04" strokeWidth="1.4" strokeLinejoin="round" />
        <circle cx="60" cy="9" r="3.5" fill="#eab308" stroke="#ca8a04" strokeWidth="1.2" />
      </g>
    );
  }
  if (equip === "flask") {
    return (
      <g>
        <rect x="5" y="44" width="12" height="4" rx="1.5" fill="#bae6fd" stroke="#0284c7" strokeWidth="1.2" />
        <rect x="7" y="48" width="8" height="14" fill="#e0f2fe" stroke="#0284c7" strokeWidth="1.2" />
        <path d="M9 62 L1 88 Q0 94 6 94 L16 94 Q22 94 21 88 L13 62 Z" fill="#e0f2fe" stroke="#0284c7" strokeWidth="1.3" strokeLinejoin="round" />
        <path d="M4.5 82 L17.5 82 L19.3 89 Q20 92.5 16.5 92.5 L5.5 92.5 Q2 92.5 2.7 89 Z" fill="#4cc9f0" opacity="0.85" />
        <circle cx="9" cy="86" r="1.6" fill="#ffffff" />
        <circle cx="14" cy="89" r="1.2" fill="#ffffff" />
      </g>
    );
  }
  if (equip === "glasses") {
    return (
      <g fill="none" stroke="#374151" strokeWidth="2.6" strokeLinecap="round">
        <circle cx="47" cy="60" r="12" />
        <circle cx="73" cy="60" r="12" />
        <path d="M59 58 Q60 55 61 58" />
        <path d="M35 57 L24 52" />
        <path d="M85 57 L96 52" />
      </g>
    );
  }
  if (equip === "crown") {
    return (
      <g>
        <path d="M38 14 L46 2 L55 10 L60 1 L65 10 L74 2 L82 14 Q60 20 38 14 Z" fill="var(--star)" stroke="#e8930c" strokeWidth="1.4" strokeLinejoin="round" />
        <circle cx="46" cy="2" r="2.4" fill="#ff5d7e" />
        <circle cx="60" cy="1" r="2.6" fill="#ff5d7e" />
        <circle cx="74" cy="2" r="2.4" fill="#ff5d7e" />
        <circle cx="60" cy="13" r="2.4" fill="#4cc9f0" />
      </g>
    );
  }
  return null;
}

type NoaMascotProps = {
  size?: number;
  variant?: MascotVariant;
  animate?: boolean;
  equip?: MascotEquip;
};

// The ノア mascot: the user's sent picture, round-cropped, with the
// variant / equipment overlays on top.
function NoaMascot({
  size = 92,
  variant = "normal",
  animate = true,
  equip = "none",
}: NoaMascotProps) {
  return (
    <span
      className={`relative inline-block shrink-0 overflow-hidden rounded-full align-middle ${
        animate ? "bob" : ""
      }`}
      style={{ width: size, height: size }}
      role="img"
      aria-label="カラピチのノアのマスコット"
    >
      <img
        src={noaPhoto}
        alt=""
        width={size}
        height={size}
        draggable={false}
        className="block h-full w-full object-cover"
      />
      {variant !== "normal" || equip !== "none" ? (
        <svg
          viewBox="0 0 120 120"
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 h-full w-full"
        >
          {variant === "star" ? <NoaWarpStar /> : null}
          {variant === "happy" ? (
            <g
              fill="var(--star)"
              stroke="#e8930c"
              strokeWidth="0.8"
              strokeLinejoin="round"
            >
              <path d="M14 4 l1.7 3.8 4.1.4-3.1 2.8.9 4-3.6-2.1-3.6 2.1.9-4-3.1-2.8 4.1-.4z" />
              <path d="M103 32 l1.3 2.9 3.1.3-2.3 2.1.7 3-2.7-1.6-2.7 1.6.7-3-2.3-2.1 3.1-.3z" />
            </g>
          ) : null}
          {variant === "sleep" ? (
            <g fontWeight="800" fill="var(--mint)">
              <text x="86" y="32" fontSize="17">
                Z
              </text>
              <text x="99" y="18" fontSize="12">
                Z
              </text>
            </g>
          ) : null}
          <NoaEquip equip={equip} />
        </svg>
      ) : null}
    </span>
  );
}

// The displayed child's mascot: renders the pink mascot or
// カラピチのノア depending on the character provided at the app root.
function Mascot(props: {
  size?: number;
  variant?: "normal" | "star" | "happy" | "sleep";
  animate?: boolean;
  equip?: MascotEquip;
}) {
  const character = useContext(CharacterContext);
  return character === "noa" ? (
    <NoaMascot {...props} />
  ) : (
    <KirbyMascot {...props} />
  );
}

// Section heading with a small mascot and star, used across the home
// tab so the mascot shows up everywhere, not just in the HUD.
function SectionTitle({
  children,
  variant = "normal",
  equip = "none",
}: {
  children: string;
  variant?: "normal" | "star" | "happy" | "sleep";
  equip?: MascotEquip;
}) {
  return (
    <h2 className="flex items-center gap-2 text-lg font-extrabold">
      <Mascot size={34} variant={variant} animate={false} equip={equip} />
      {children}
      <StarIcon size={18} />
    </h2>
  );
}

// Explanatory text lives behind a 「説明」 button that opens a
// sub-screen (modal), instead of sitting on the page permanently
// (user request 2026-11-28: 説明文は全部サブ画面化).
type HelpContent = { title: string; body: ReactNode };

function HelpButton({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="min-h-[36px] shrink-0 rounded-full bg-[var(--surface-2)] px-4 text-sm font-extrabold text-[var(--pink-deep)]"
    >
      説明
    </button>
  );
}

function HelpModal({
  help,
  onClose,
}: {
  help: HelpContent;
  onClose: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={help.title}
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-[var(--radius)] bg-[var(--surface)] p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <p className="text-base font-extrabold">{help.title}</p>
        <div className="mt-2 space-y-2 text-sm leading-relaxed text-[var(--dim)]">
          {help.body}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="mt-4 min-h-[44px] w-full rounded-full bg-[var(--gold)] font-extrabold text-[#4a3200]"
        >
          とじる
        </button>
      </div>
    </div>
  );
}

// Label for a completion-bonus grant row (history / calendar detail).
function grantLabel(g: {
  kind: "subject" | "all_day" | "handwriting";
  subject: string | null;
  handwriting_avg: number | null;
}): string {
  if (g.kind === "subject") return `${g.subject} コンプリート`;
  if (g.kind === "handwriting")
    return `${g.subject} 字ボーナス${
      g.handwriting_avg != null ? `（平均${g.handwriting_avg}点）` : ""
    }`;
  return "全教科コンプリート（翌日分）";
}

// Downscales any picked photo to a JPEG (max 1600px) so uploads stay
// small and every browser can display them, whatever the source format.
async function photoToJpeg(
  file: File,
): Promise<{ dataBase64: string; mimeType: string }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("画像を読み込めませんでした"));
      el.src = url;
    });
    const max = 1600;
    const scale = Math.min(
      1,
      max / Math.max(img.naturalWidth, img.naturalHeight),
    );
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const cx = canvas.getContext("2d");
    if (!cx) return await fileToBase64(file);
    cx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    const dataBase64 = dataUrl.split(",")[1];
    if (!dataBase64) return await fileToBase64(file);
    return { dataBase64, mimeType: "image/jpeg" };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Fetches an already-uploaded proof photo (for re-scoring) and returns
// it in the same base64 shape the actions accept.
async function urlToPhoto(
  url: string,
): Promise<{ dataBase64: string; mimeType: string }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error("写真を読み込めませんでした");
  const blob = await res.blob();
  const file = new File([blob], "proof", { type: blob.type });
  return await photoToJpeg(file);
}

function PinPad({
  label,
  onDone,
  onCancel,
  error,
}: {
  label: string;
  onDone: (pin: string) => void;
  onCancel?: () => void;
  error?: string | null;
}) {
  const [pin, setPin] = useState("");
  const press = (k: string) => {
    if (k === "del") {
      setPin((p) => p.slice(0, -1));
      return;
    }
    if (pin.length >= 4) return;
    const next = pin + k;
    setPin(next);
    if (next.length === 4) onDone(next);
  };
  return (
    <div className="rounded-[var(--radius)] bg-[var(--surface-2)] p-4">
      <p className="text-center text-sm font-bold text-[var(--text)]">{label}</p>
      <div className="mt-3 flex justify-center gap-2" aria-hidden="true">
        {[0, 1, 2, 3].map((i) => (
          <span
            key={i}
            className={`h-4 w-4 rounded-full border-2 border-[var(--pink-deep)] ${
              i < pin.length ? "bg-[var(--pink)]" : "bg-transparent"
            }`}
          />
        ))}
      </div>
      {error ? (
        <p className="mt-2 text-center text-sm font-bold text-[var(--accent)]">
          {error}
        </p>
      ) : null}
      <div className="mx-auto mt-4 grid max-w-[240px] grid-cols-3 gap-2">
        {["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "del"].map(
          (k, i) =>
            k === "" ? (
              <span key={i} />
            ) : (
              <button
                key={i}
                type="button"
                aria-label={k === "del" ? "1文字消す" : `数字 ${k}`}
                onClick={() => press(k)}
                className="min-h-[48px] rounded-xl bg-[var(--surface)] text-xl font-bold text-[var(--text)] active:bg-[var(--border)]"
              >
                {k === "del" ? "⌫" : k}
              </button>
            ),
        )}
      </div>
      {onCancel ? (
        <button
          type="button"
          onClick={onCancel}
          className="mt-3 w-full text-sm font-bold text-[var(--dim)]"
        >
          キャンセル
        </button>
      ) : null}
    </div>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const today = useMemo(localToday, []);
  const childrenQuery = useQuery({
    queryKey: ["children", today],
    queryFn: () => api.listChildren({ today }),
  });
  const childList = childrenQuery.data?.children ?? [];
  const [selectedChildId, setSelectedChildId] = useState<number | null>(
    storedChildId,
  );
  const childId =
    selectedChildId != null && childList.some((c) => c.id === selectedChildId)
      ? selectedChildId
      : (childList[0]?.id ?? null);
  const currentChild = childList.find((c) => c.id === childId) ?? null;

  const selectChild = (id: number) => {
    setSelectedChildId(id);
    try {
      window.localStorage.setItem(CHILD_STORAGE_KEY, String(id));
    } catch {
      // Selection just won't persist across opens.
    }
  };

  const state = useQuery({
    queryKey: ["state", today, childId],
    queryFn: async () => {
      if (childId == null) throw new Error("子どもが選ばれていません");
      return api.getState({ today, childId });
    },
    enabled: childId != null,
  });

  const [tab, setTab] = useState<"home" | "calendar" | "parent">("home");
  // Sub-screen with explanatory text, opened from a 「説明」 button.
  const [help, setHelp] = useState<HelpContent | null>(null);
  // Add-a-child form next to the top child switcher (up to
  // MAX_CHILDREN children). Adding is a parent action, so when a PIN
  // is set the form asks for it via PinPad before calling addChild.
  const [showTopAdd, setShowTopAdd] = useState(false);
  const [topAddName, setTopAddName] = useState("");
  const [topAddMsg, setTopAddMsg] = useState<string | null>(null);
  const [showTopAddPin, setShowTopAddPin] = useState(false);
  const addChildTop = useMutation({
    mutationFn: async (pin?: string) =>
      await api.addChild({ name: topAddName.trim(), pin }),
    onSuccess: (res) => {
      setTopAddName("");
      setTopAddMsg(null);
      setShowTopAdd(false);
      setShowTopAddPin(false);
      invalidate();
      selectChild(res.id);
    },
    onError: (e) => {
      setShowTopAddPin(false);
      setTopAddMsg(e.message);
    },
  });
  // Study is recorded by completing a task (one tap on 完了）. A
  // notebook photo can be attached to each task directly from the
  // task's own camera button (no expanding panel); the 完了 tap then
  // completes the task with its photo. The quiz score has its own
  // fixed section, separate from tasks — entered only when there
  // was a quiz.
  const [quizSubject, setQuizSubject] = useState<string>("国語");
  const [quizScore, setQuizScore] = useState<number | null>(null);
  const [quizMsg, setQuizMsg] = useState<string | null>(null);
  const [quizError, setQuizError] = useState<string | null>(null);
  // Mock-exam deviation （偏差値）: its own fixed section next to the
  // quiz section, likewise separate from tasks — entered only when
  // there was a mock exam. The report can be attached as a photo or
  // as the original PDF; either is read by the app and stored with
  // the record for the parent's approval.
  const [hensachiSubject, setHensachiSubject] = useState<string>("国語");
  const [hensachiValue, setHensachiValue] = useState<number | null>(null);
  const [hensachiMsg, setHensachiMsg] = useState<string | null>(null);
  const [hensachiError, setHensachiError] = useState<string | null>(null);
  const [hensachiReadMsg, setHensachiReadMsg] = useState<string | null>(null);
  const [hensachiPhoto, setHensachiPhoto] = useState<{
    dataBase64: string;
    mimeType: string;
  } | null>(null);
  const [hensachiReportPdf, setHensachiReportPdf] = useState<{
    dataBase64: string;
    mimeType: string;
    name: string;
  } | null>(null);
  const hensachiPhotoInputRef = useRef<HTMLInputElement>(null);
  const hensachiPdfInputRef = useRef<HTMLInputElement>(null);
  const [completeFeedback, setCompleteFeedback] = useState<{
    points: number;
    quizBonusPoints: number;
    handwritingScore: number | null;
    handwritingComment: string | null;
    hadPhoto: boolean;
  } | null>(null);
  // Notebook photos attached per task (task id -> photo), waiting to
  // be sent with that task's completion.
  const [taskPhotos, setTaskPhotos] = useState<
    Record<number, { dataBase64: string; mimeType: string }>
  >({});
  // Which task the shared camera input is currently attaching to.
  const photoTargetRef = useRef<number | null>(null);
  // Self-study room: minutes are picked in 30-minute units.
  const [roomMinutes, setRoomMinutes] = useState<number>(30);
  // Free-entry minutes for the self-study room; while this is
  // non-empty it, not the 30/60 preset buttons, decides the minutes.
  const [roomCustom, setRoomCustom] = useState("");
  const [roomMsg, setRoomMsg] = useState<string | null>(null);
  const [roomError, setRoomError] = useState<string | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);

  const onPickPhoto = async (file: File | undefined) => {
    const targetId = photoTargetRef.current;
    if (!file || targetId == null) return;
    setPhotoError(null);
    try {
      const photo = await photoToJpeg(file);
      setTaskPhotos((prev) => ({ ...prev, [targetId]: photo }));
    } catch {
      try {
        const photo = await fileToBase64(file);
        setTaskPhotos((prev) => ({ ...prev, [targetId]: photo }));
      } catch {
        setPhotoError("写真を読み込めませんでした。別の写真で試してね");
      }
    }
    if (photoInputRef.current) photoInputRef.current.value = "";
  };

  const [gameMinutes, setGameMinutes] = useState<number>(30);
  const [playPin, setPlayPin] = useState<string | null>(null);
  const [showPlayPin, setShowPlayPin] = useState(false);
  const [playError, setPlayError] = useState<string | null>(null);
  const [justPlayed, setJustPlayed] = useState<{
    minutes: number;
    points: number;
  } | null>(null);
  const [quizReadMsg, setQuizReadMsg] = useState<string | null>(null);
  // The quiz photo the child just attached, kept as a preview so it is
  // obvious the photo went in (the photo itself is only used to read
  // the score; it is not stored).
  const [quizPhoto, setQuizPhoto] = useState<{
    dataBase64: string;
    mimeType: string;
  } | null>(null);
  const quizPhotoInputRef = useRef<HTMLInputElement>(null);
  const [taskError, setTaskError] = useState<string | null>(null);
  const [taskMsg, setTaskMsg] = useState<string | null>(null);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["state"] });
    void queryClient.invalidateQueries({ queryKey: ["children"] });
    void queryClient.invalidateQueries({ queryKey: ["calendarDay"] });
  };

  // Switching children clears the previous child's in-flight form
  // feedback so nothing leaks across.
  useEffect(() => {
    setCompleteFeedback(null);
    setJustPlayed(null);
    setPlayError(null);
    setTaskError(null);
    setTaskMsg(null);
    setQuizScore(null);
    setQuizReadMsg(null);
    setQuizPhoto(null);
    setQuizMsg(null);
    setQuizError(null);
    setHensachiValue(null);
    setHensachiReadMsg(null);
    setHensachiPhoto(null);
    setHensachiReportPdf(null);
    setHensachiMsg(null);
    setHensachiError(null);
    setTaskPhotos({});
    setRoomMsg(null);
    setRoomError(null);
    setShowPlayPin(false);
  }, [childId]);

  const startPlay = useMutation({
    mutationFn: async (pin: string | undefined) => {
      if (childId == null) throw new Error("子どもが選ばれていません");
      return await api.startPlay({
        childId,
        gameMinutes,
        localDate: today,
        localTime: localTimeNow(),
        pin,
      });
    },
    onSuccess: (_res, pin) => {
      setJustPlayed(null);
      setPlayError(null);
      setShowPlayPin(false);
      if (pin) setPlayPin(pin);
      invalidate();
    },
    onError: (e) => {
      setPlayError(e.message);
      setPlayPin(null);
    },
  });

  const addPlayTime = useMutation({
    mutationFn: async (args: { id: number; minutes: number }) =>
      await api.addPlayTime(args),
    onSuccess: () => invalidate(),
    onError: (e) => setPlayError(e.message),
  });

  const missedCheck = useMutation({
    mutationFn: async (id: number) => await api.reportMissedCheck({ id }),
    onSuccess: () => invalidate(),
  });

  const endPlay = useMutation({
    mutationFn: async (id: number) => await api.endPlay({ id }),
    onSuccess: (res) => {
      setJustPlayed({ minutes: res.gameMinutes, points: res.pointsSpent });
      setPlayError(null);
      invalidate();
    },
    onError: (e) => setPlayError(e.message),
  });

  const readQuiz = useMutation({
    mutationFn: async (photo: { dataBase64: string; mimeType: string }) =>
      await api.readQuizScore({ photo }),
    onSuccess: (res) => {
      if (res.score != null) {
        setQuizScore(res.score);
        setQuizReadMsg(
          `読み取り：${res.score}点。ちがったら下で直してね`,
        );
      } else {
        setQuizReadMsg(
          "読めなかったよ。下に入れてね",
        );
      }
    },
    onError: () =>
      setQuizReadMsg("読めなかったよ。下に入れてね"),
  });

  const onPickQuizPhoto = async (file: File | undefined) => {
    if (!file) return;
    setQuizReadMsg(null);
    setQuizPhoto(null);
    try {
      const photo = await photoToJpeg(file);
      setQuizPhoto(photo);
      readQuiz.mutate(photo);
    } catch {
      try {
        const photo = await fileToBase64(file);
        setQuizPhoto(photo);
        readQuiz.mutate(photo);
      } catch {
        setQuizReadMsg("写真が読めなかったよ。別の写真で試してね");
      }
    }
  };

  const completeTask = useMutation({
    mutationFn: async (args: { id: number }) => {
      const photo = taskPhotos[args.id];
      return await api.completeDailyTask({
        id: args.id,
        ...(photo ? { proofPhoto: photo } : {}),
      });
    },
    onSuccess: (res, args) => {
      setTaskError(null);
      setTaskMsg("申請したよ！確認待ち");
      setCompleteFeedback({
        points: res.points,
        quizBonusPoints: res.quizBonusPoints,
        handwritingScore: res.handwritingScore,
        handwritingComment: res.handwritingComment,
        hadPhoto: taskPhotos[args.id] != null,
      });
      setTaskPhotos((prev) => {
        const next = { ...prev };
        delete next[args.id];
        return next;
      });
      invalidate();
    },
    onError: (e) => setTaskError(e.message),
  });

  // Standalone quiz-score entry (its own section, not tied to a task).
  const logQuiz = useMutation({
    mutationFn: async () => {
      if (childId == null) throw new Error("子どもが選ばれていません");
      if (quizScore == null || !Number.isFinite(quizScore)) {
        throw new Error("点数を入れてね");
      }
      return await api.logQuizScore({
        childId,
        subject: quizSubject,
        score: quizScore,
        localDate: today,
        ...(quizPhoto ? { proofPhoto: quizPhoto } : {}),
      });
    },
    onSuccess: (res) => {
      setQuizError(null);
      setQuizMsg(
        res.quizBonusPoints > 0
          ? `記録したよ！テストボーナス +${res.quizBonusPoints}ポイント`
          : "記録したよ！確認待ち",
      );
      setQuizScore(null);
      setQuizPhoto(null);
      setQuizReadMsg(null);
      if (quizPhotoInputRef.current) quizPhotoInputRef.current.value = "";
      invalidate();
    },
    onError: (e) => setQuizError(e.message),
  });

  const readHensachi = useMutation({
    mutationFn: async (
      images: { dataBase64: string; mimeType: string }[],
    ) =>
      await api.readHensachiReport({ subject: hensachiSubject, images }),
    onSuccess: (res) => {
      if (res.deviation != null) {
        setHensachiValue(res.deviation);
        setHensachiReadMsg(
          `読み取り：偏差値 ${res.deviation}。ちがったら下で直してね`,
        );
      } else {
        setHensachiReadMsg(
          "読めなかったよ。下に入れてね",
        );
      }
    },
    onError: () =>
      setHensachiReadMsg("読めなかったよ。下に入れてね"),
  });

  const onPickHensachiPhoto = async (file: File | undefined) => {
    if (!file) return;
    setHensachiReadMsg(null);
    setHensachiPhoto(null);
    setHensachiReportPdf(null);
    try {
      const photo = await photoToJpeg(file);
      setHensachiPhoto(photo);
      readHensachi.mutate([photo]);
    } catch {
      try {
        const photo = await fileToBase64(file);
        setHensachiPhoto(photo);
        readHensachi.mutate([photo]);
      } catch {
        setHensachiReadMsg("写真が読めなかったよ。別の写真で試してね");
      }
    }
  };

  const onPickHensachiPdf = async (file: File | undefined) => {
    if (!file) return;
    setHensachiReadMsg(null);
    setHensachiPhoto(null);
    setHensachiReportPdf(null);
    try {
      const stored = await fileToBase64(file);
      setHensachiReportPdf({ ...stored, name: file.name });
      const { pdfFileToImages } = await import("./pdfRead");
      const images = await pdfFileToImages(file);
      if (images.length === 0) {
        setHensachiReadMsg(
          "PDFが読めなかったよ。下に入れてね",
        );
        return;
      }
      readHensachi.mutate(images);
    } catch {
      setHensachiReadMsg(
        "PDFが読めなかったよ。下に入れてね",
      );
    }
  };

  // Standalone mock-exam deviation entry (its own section, not tied
  // to a task), mirroring the quiz-score entry.
  const logHensachi = useMutation({
    mutationFn: async () => {
      if (childId == null) throw new Error("子どもが選ばれていません");
      if (hensachiValue == null || !Number.isFinite(hensachiValue)) {
        throw new Error("偏差値を入れてね");
      }
      return await api.logHensachi({
        childId,
        subject: hensachiSubject,
        deviation: hensachiValue,
        localDate: today,
        ...(hensachiReportPdf
          ? {
              reportPdf: {
                dataBase64: hensachiReportPdf.dataBase64,
                mimeType: hensachiReportPdf.mimeType,
              },
            }
          : hensachiPhoto
            ? { proofPhoto: hensachiPhoto }
            : {}),
      });
    },
    onSuccess: (res) => {
      setHensachiError(null);
      setHensachiMsg(
        res.hensachiBonusPoints > 0
          ? `記録したよ！偏差値ボーナス +${res.hensachiBonusPoints}ポイント`
          : "記録したよ！確認待ち",
      );
      setHensachiValue(null);
      setHensachiPhoto(null);
      setHensachiReportPdf(null);
      setHensachiReadMsg(null);
      if (hensachiPhotoInputRef.current)
        hensachiPhotoInputRef.current.value = "";
      if (hensachiPdfInputRef.current) hensachiPdfInputRef.current.value = "";
      invalidate();
    },
    onError: (e) => setHensachiError(e.message),
  });

  const logRoom = useMutation({
    mutationFn: async () => {
      if (childId == null) throw new Error("子どもが選ばれていません");
      return await api.logSelfStudyRoom({
        childId,
        minutes: roomMinutes,
        localDate: today,
      });
    },
    onSuccess: (res) => {
      setRoomError(null);
      setRoomMsg(
        `記録したよ！${res.points}ポイント（確認待ち）`,
      );
      invalidate();
    },
    onError: (e) => setRoomError(e.message),
  });

  const pickTask = useMutation({
    mutationFn: async (poolId: number) =>
      await api.pickTaskForToday({ poolId, localDate: today }),
    onSuccess: () => {
      setTaskError(null);
      setTaskMsg(
        "確認をお願いしたよ",
      );
      invalidate();
    },
    onError: (e) => setTaskError(e.message),
  });

  const removeTask = useMutation({
    mutationFn: async (id: number) => await api.removeDailyTask({ id }),
    onSuccess: () => {
      setTaskError(null);
      setTaskMsg("取り消しました");
      invalidate();
    },
    onError: (e) => setTaskError(e.message),
  });

  const updateTaskMinutes = useMutation({
    mutationFn: async (args: { id: number; minutes: number }) =>
      await api.updateDailyTaskMinutes(args),
    onSuccess: () => {
      setTaskError(null);
      invalidate();
    },
    onError: (e) => setTaskError(e.message),
  });

  const approve = useMutation({
    mutationFn: async (args: {
      id: number;
      pin?: string;
      carryToTomorrow?: boolean;
    }) => await api.approveSession(args),
    onSuccess: () => invalidate(),
  });
  const reject = useMutation({
    mutationFn: async (args: { id: number; pin?: string }) =>
      await api.rejectSession(args),
    onSuccess: () => invalidate(),
  });
  const scoreHw = useMutation({
    mutationFn: async (args: {
      id: number;
      photo: { dataBase64: string; mimeType: string };
      pin?: string;
    }) => await api.scoreHandwriting(args),
    onSuccess: () => invalidate(),
  });

  if (childrenQuery.isPending || state.isPending) {
    return (
      <div className="min-h-screen bg-[var(--bg)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <p className="py-16 text-center text-[var(--dim)]">よみこみ中…</p>
      </div>
    );
  }
  if (childrenQuery.error || childList.length === 0) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <div className="py-16 text-center">
          <p className="font-bold text-[var(--text)]">
            子どもの情報を読み込めませんでした
          </p>
          <button
            type="button"
            onClick={() => childrenQuery.refetch()}
            className="mt-4 rounded-full bg-[var(--accent)] px-6 py-2 font-bold text-white"
          >
            もう一度
          </button>
        </div>
      </div>
    );
  }
  if (state.error || !state.data) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <div className="py-16 text-center">
          <p className="font-bold text-[var(--text)]">
            読み込めませんでした
          </p>
          <button
            type="button"
            onClick={() => state.refetch()}
            className="mt-4 rounded-full bg-[var(--accent)] px-6 py-2 font-bold text-white"
          >
            もう一度
          </button>
        </div>
      </div>
    );
  }

  const s = state.data;
  const gameMinutesAffordable = Math.floor(s.balance / s.pointsPerGameMinute);
  const startCost = gameMinutes * s.pointsPerGameMinute;
  const canAffordStart = s.balance >= startCost;
  const playAnchorBalance = s.activePlay
    ? s.balance + s.activePlay.spent_so_far
    : 0;
  const pendingSessions = s.sessions.filter((x) => x.status === "pending");
  const historySessions = s.sessions.filter((x) => x.status === "approved");
  const todayPercent =
    s.todayDayType === "weekend"
      ? s.weekendBonusPercent
      : s.weekdayBonusPercent;
  const roomPreview = previewDayBonus(
    roomMinutes,
    s.studyMinutesPerPoint,
    todayPercent,
  );
  const pickedPoolIds = new Set(
    s.todayTasks
      .map((t) => t.pool_id)
      .filter((id): id is number => id != null),
  );
  // The day's list proper holds parent-approved items; the child's own
  // picks wait below it until a parent approves them.
  const approvedTasks = s.todayTasks.filter(
    (t) => t.approval_status === "approved",
  );
  const pendingPickTasks = s.todayTasks.filter(
    (t) => t.approval_status === "pending",
  );
  // Points a standalone quiz entry will earn: the per-subject
  // quiz-bonus rule when it matches, else the score ÷ 10 rounded
  // (mirrors the server's logQuizScore).
  const quizRuleBonus =
    quizScore != null && Number.isFinite(quizScore)
      ? previewQuizBonus(quizSubject, quizScore, s.quizBonusRules).bonus
      : 0;
  const quizPreviewPoints =
    quizRuleBonus > 0
      ? quizRuleBonus
      : quizScore != null && Number.isFinite(quizScore)
        ? Math.round(quizScore / 10)
        : 0;
  // Points a standalone deviation entry will earn: the per-subject
  // deviation-bonus rule when it matches, else 0 (mirrors the
  // server's logHensachi).
  const hensachiPreviewPoints =
    hensachiValue != null && Number.isFinite(hensachiValue)
      ? previewHensachiBonus(hensachiSubject, hensachiValue, s.hensachiBonusRules)
          .bonus
      : 0;


  const startPlayFlow = () => {
    setJustPlayed(null);
    setPlayError(null);
    if (!Number.isFinite(gameMinutes) || gameMinutes < 1) {
      setPlayError("時間を入れてね");
      return;
    }
    if (!canAffordStart) {
      setPlayError(
        `ポイントが足りないよ（あと ${startCost - s.balance} ポイント）`,
      );
      return;
    }
    if (!s.hasPin) {
      startPlay.mutate(undefined);
    } else if (playPin) {
      startPlay.mutate(playPin);
    } else {
      setShowPlayPin(true);
    }
  };

  return (
    <CharacterContext.Provider value={currentChild?.character ?? "kirby"}>
    <div
      className="relative min-h-screen bg-[var(--bg)] text-[var(--text)]"
      data-child-theme={
        currentChild?.character === "noa"
          ? "noa"
          : (currentChild?.theme_color ?? "pink")
      }
    >
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 overflow-hidden"
      >
        <StarIcon size={26} className="twinkle absolute left-[6%] top-[12%]" />
        <StarIcon
          size={18}
          className="twinkle absolute right-[10%] top-[6%]"
        />
        <StarIcon
          size={20}
          className="twinkle absolute right-[16%] top-[46%]"
        />
        <StarIcon size={15} className="twinkle absolute left-[10%] top-[62%]" />
        <StarIcon size={22} className="twinkle absolute left-[45%] top-[88%]" />
        <StarIcon size={14} className="twinkle absolute right-[38%] top-[24%]" />
        <StarIcon size={19} className="twinkle absolute left-[26%] top-[38%]" />
        <StarIcon size={13} className="twinkle absolute right-[6%] top-[74%]" />
        <StarIcon size={16} className="twinkle absolute left-[64%] top-[56%]" />
      </div>
      <main className="relative mx-auto w-full max-w-xl px-4 pb-10">
        {/* Child switcher */}
        <div
          className="flex flex-wrap gap-2 pt-5"
          role="group"
          aria-label="子どもの切り替え"
        >
          {childList.map((c) => (
            <button
              key={c.id}
              type="button"
              aria-pressed={c.id === childId}
              aria-label={`${c.name}に切り替え（残高${c.balance}ポイント）`}
              onClick={() => selectChild(c.id)}
              className={`flex min-h-[48px] items-center gap-1.5 rounded-full px-5 text-base font-extrabold ${
                c.id === childId
                  ? "bg-[var(--pink-deep)] text-white"
                  : "bg-[var(--surface)] text-[var(--dim)]"
              }`}
            >
              {c.character === "noa" ? (
                <NoaMascot size={26} animate={false} />
              ) : (
                <KirbyMascot size={26} animate={false} />
              )}
              {c.name}
              <span className="ml-2 text-sm tabular-nums opacity-80">
                ★{c.balance}
              </span>
              {c.pending_count > 0 ? (
                <span className="ml-1 rounded-full bg-[var(--gold)] px-2 py-0.5 text-xs font-extrabold text-[#4a3200]">
                  確認待ち{c.pending_count}
                </span>
              ) : null}
            </button>
          ))}
          {childList.length < MAX_CHILDREN ? (
            <button
              type="button"
              aria-label="子どもを追加"
              aria-expanded={showTopAdd}
              onClick={() => {
                setTopAddMsg(null);
                setShowTopAddPin(false);
                setShowTopAdd((v) => !v);
              }}
              className="min-h-[48px] rounded-full border-2 border-dashed border-[var(--pink-deep)] bg-[var(--surface)] px-5 text-base font-extrabold text-[var(--pink-deep)]"
            >
              ＋ 子どもを追加
            </button>
          ) : null}
          <HelpButton
            label="表示中の子どもの説明"
            onClick={() =>
              setHelp({
                title: "表示中の子ども",
                body: (
                  <p>
                    いま表示中：{currentChild?.name ?? ""}
                    （名前ボタンで切り替え）
                  </p>
                ),
              })
            }
          />
        </div>

        {/* Add-a-child form (next to the switcher above) */}
        {showTopAdd && childList.length < MAX_CHILDREN ? (
          <div className="mt-3 rounded-[var(--radius)] border-2 border-[var(--border)] bg-[var(--surface)] p-4">
            {showTopAddPin ? (
              <PinPad
                label="保護者のPINを入力"
                error={topAddMsg}
                onCancel={() => setShowTopAddPin(false)}
                onDone={(entered) => addChildTop.mutate(entered)}
              />
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    {...FIELDS.addChild.name}
                    type="text"
                    aria-label="追加する子どもの名前"
                    placeholder="例：千華"
                    value={topAddName}
                    onChange={(e) => setTopAddName(e.target.value)}
                    className="min-h-[44px] w-40 rounded-lg bg-[var(--surface-2)] px-3 py-2 font-bold text-[var(--text)] outline-none"
                  />
                  <button
                    type="button"
                    disabled={!topAddName.trim() || addChildTop.isPending}
                    onClick={() => {
                      setTopAddMsg(null);
                      if (s.hasPin) {
                        setShowTopAddPin(true);
                      } else {
                        addChildTop.mutate(undefined);
                      }
                    }}
                    className="min-h-[44px] rounded-full bg-[var(--gold)] px-5 font-extrabold text-[#4a3200] disabled:opacity-50"
                  >
                    追加
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowTopAdd(false);
                      setTopAddMsg(null);
                    }}
                    className="min-h-[44px] rounded-full bg-[var(--surface-2)] px-4 font-extrabold text-[var(--dim)]"
                  >
                    やめる
                  </button>
                </div>
                {topAddMsg ? (
                  <p className="mt-2 text-sm font-bold text-[var(--accent)]">
                    {topAddMsg}
                  </p>
                ) : null}
              </>
            )}
          </div>
        ) : null}

        {/* HUD */}
        <section className="pt-4" aria-label="ポイント残高">
          <div className="rounded-[var(--radius)] border-2 border-[var(--border)] bg-[var(--surface)] p-5">
            <div className="flex items-center gap-4">
              <Mascot size={92} variant="star" />
              <div className="min-w-0">
                <p className="text-sm font-bold text-[var(--dim)]">
                  {currentChild?.name}のポイント
                </p>
                {currentChild?.character === "noa" ? (
                  <p className="mt-1 inline-block rounded-full bg-[var(--surface-2)] px-3 py-0.5 text-xs font-extrabold text-[var(--pink-deep)]">
                    カラピチのノア
                  </p>
                ) : null}
                <div className="mt-1 flex items-end gap-2">
                  <StarIcon size={38} />
                  <span className="text-5xl font-extrabold tabular-nums leading-none text-[var(--pink-deep)]">
                    {s.balance}
                  </span>
                  <span className="pb-1 text-lg font-bold text-[var(--dim)]">
                    ポイント
                  </span>
                </div>
              </div>
            </div>
            <p className="mt-3 text-xl font-extrabold">
              Roblox{" "}
              <span className="text-[var(--accent)]">
                {gameMinutesAffordable}分
              </span>{" "}
              遊べる！
            </p>
            {s.pendingCount > 0 ? (
              <p className="mt-2 inline-block rounded-full bg-[var(--surface-2)] px-3 py-1 text-sm font-bold text-[var(--gold-text)]">
                確認待ち {s.pendingCount}件
                {s.pendingPoints > 0
                  ? `（${s.pendingPoints}ポイント分）`
                  : ""}
              </p>
            ) : null}
            <div className="mt-4 grid grid-cols-2 gap-2 text-center">
              <div className="rounded-xl bg-[var(--surface-2)] px-2 py-3">
                <p className="text-2xl font-extrabold tabular-nums">
                  {s.todayGameMinutes}
                  <span className="text-sm">分</span>
                </p>
                <p className="text-xs font-bold text-[var(--dim)]">
                  今日のゲーム
                </p>
              </div>
              <div className="rounded-xl bg-[var(--surface-2)] px-2 py-3">
                <p className="text-2xl font-extrabold tabular-nums text-[var(--gold-text)]">
                  {s.streakDays}
                  <span className="text-sm">日</span>
                </p>
                <p className="text-xs font-bold text-[var(--dim)]">
                  連続勉強
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Tabs */}
        <div
          className="mt-5 grid grid-cols-3 gap-2"
          role="tablist"
          aria-label="画面切り替え"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "home"}
            onClick={() => setTab("home")}
            className={`min-h-[48px] rounded-full text-base font-extrabold ${
              tab === "home"
                ? "bg-[var(--mint)] text-[#07304a]"
                : "bg-[var(--surface)] text-[var(--dim)]"
            }`}
          >
            勉強
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "calendar"}
            onClick={() => setTab("calendar")}
            className={`min-h-[48px] rounded-full text-base font-extrabold ${
              tab === "calendar"
                ? "bg-[var(--pink-deep)] text-white"
                : "bg-[var(--surface)] text-[var(--dim)]"
            }`}
          >
            遊びカレンダー
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "parent"}
            onClick={() => setTab("parent")}
            className={`min-h-[48px] rounded-full text-base font-extrabold ${
              tab === "parent"
                ? "bg-[var(--gold)] text-[#4a3200]"
                : "bg-[var(--surface)] text-[var(--dim)]"
            }`}
          >
            保護者
            {s.pendingCount > 0 ? `（${s.pendingCount}）` : ""}
          </button>
        </div>

        {tab === "home" && childId != null ? (
          <>
            {/* Today's tasks */}
            <section className="mt-5" aria-label="今日やることリスト">
              <SectionTitle>今日やること</SectionTitle>
              <input
                ref={photoInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                aria-label="終わった勉強の写真"
                className="hidden"
                onChange={(e) => {
                  void onPickPhoto(e.target.files?.[0]);
                }}
              />
              {taskError ? (
                <p className="mt-2 text-sm font-bold text-[var(--accent)]">
                  {taskError}
                </p>
              ) : null}
              {photoError ? (
                <p className="mt-2 text-sm font-bold text-[var(--accent)]">
                  {photoError}
                </p>
              ) : null}
              {taskMsg ? (
                <p className="pop-in mt-2 rounded-xl bg-[var(--surface)] p-3 text-sm font-extrabold text-[var(--gold-text)]">
                  {taskMsg}
                </p>
              ) : null}
              {completeFeedback != null ? (
                <div className="pop-in mt-2 rounded-xl bg-[var(--surface)] p-3 text-center">
                  <div className="flex justify-center">
                    <Mascot size={64} variant="happy" equip="crown" />
                  </div>
                  {completeFeedback.quizBonusPoints > 0 ? (
                    <p className="font-extrabold text-[var(--accent)]">
                      テストボーナス +{completeFeedback.quizBonusPoints}！
                    </p>
                  ) : null}
                  {completeFeedback.hadPhoto ? (
                    completeFeedback.handwritingScore != null ? (
                      <div>
                        <p className="font-extrabold">
                          字のスコア：
                          <span className="text-2xl text-[var(--pink-deep)]">
                            {" "}
                            {completeFeedback.handwritingScore}点
                          </span>
                          {completeFeedback.handwritingScore >= s.neatThreshold
                            ? " ていねいに書けたね！"
                            : " ゆっくりていねいに書くと上がるよ"}
                        </p>
                        {completeFeedback.handwritingComment ? (
                          <p className="mt-1 text-sm text-[var(--dim)]">
                            {completeFeedback.handwritingComment}
                          </p>
                        ) : null}
                      </div>
                    ) : (
                      <p className="text-sm font-bold text-[var(--dim)]">
                        字のスコアは付けられなかったよ
                      </p>
                    )
                  ) : null}
                </div>
              ) : null}
              {s.todayTasks.length === 0 ? (
                <div className="mt-2 flex items-center gap-3 rounded-xl bg-[var(--surface)] p-3">
                  <Mascot size={56} variant="sleep" />
                  <p className="text-sm text-[var(--dim)]">
                    まだありません。下から選んでね（確認待ちになります）。
                  </p>
                </div>
              ) : null}
              {approvedTasks.length > 0 ? (
                <>
                  {(() => {
                    const totals = taskTimeTotals(approvedTasks);
                    const remaining = taskTimeTotals(
                      approvedTasks.filter((t) => t.status === "open"),
                    );
                    return (
                      <div className="mt-3 rounded-xl bg-[var(--surface)] px-4 py-3">
                        <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
                          <p className="font-extrabold">
                            合計時間{" "}
                            <span className="text-xl tabular-nums text-[var(--pink-deep)]">
                              {totals.total}
                            </span>
                            分
                          </p>
                          <p className="font-extrabold">
                            残り時間{" "}
                            <span className="text-xl tabular-nums text-[var(--mint)]">
                              {remaining.total}
                            </span>
                            分
                          </p>
                        </div>
                        {remaining.perSubject.length > 0 ? (
                          <p className="mt-1 text-sm font-bold text-[var(--dim)]">
                            残り：{" "}
                            {remaining.perSubject
                              .map((x) => `${x.subject} ${x.minutes}分`)
                              .join(" ・ ")}
                          </p>
                        ) : null}
                      </div>
                    );
                  })()}
                <ul className="mt-3 space-y-2">
                  {approvedTasks.map((t) => (
                    <li
                      key={t.id}
                      style={subjectTint(t.subject)}
                      className="rounded-xl bg-[var(--surface)] px-3 py-2"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p
                            className={`font-extrabold leading-snug ${
                              t.status === "done"
                                ? "text-[var(--dim)] line-through"
                                : ""
                            }`}
                          >
                            {taskHeadline(t)}
                          </p>
                          {taskComment(t) != null ||
                          t.status === "done" ||
                          t.is_auto ||
                          t.due_date ? (
                            <p className="mt-0.5 text-xs font-bold text-[var(--dim)]">
                              {taskComment(t) ?? ""}
                              {t.status === "done"
                                ? `${taskComment(t) ? " ・ " : ""}${t.minutes}分`
                                : ""}
                              {t.is_auto ? (
                                <span className="ml-1 rounded-full bg-[var(--surface-2)] px-2 py-0.5 font-extrabold text-[var(--pink-deep)]">
                                  自動
                                </span>
                              ) : null}
                              {t.due_date ? (
                                <span
                                  className={`ml-1 rounded-full px-2 py-0.5 font-extrabold ${
                                    dueInfo(t.due_date, today).overdue
                                      ? "bg-[var(--accent)] text-white"
                                      : "bg-[var(--surface-2)] text-[var(--dim)]"
                                  }`}
                                >
                                  {dueInfo(t.due_date, today).text}
                                </span>
                              ) : null}
                            </p>
                          ) : null}
                        </div>
                        {t.status === "done" ? (
                          <span className="shrink-0 rounded-full bg-[var(--mint)] px-2.5 py-0.5 text-xs font-extrabold text-[#07304a]">
                            {t.session_status === "approved"
                              ? "確認済"
                              : "確認待ち"}
                          </span>
                        ) : (
                          <span className="flex shrink-0 items-center gap-1 text-xs font-bold text-[var(--dim)]">
                            時間
                            <TaskMinutesInput
                              taskId={t.id}
                              title={t.title}
                              minutes={t.minutes}
                              onCommit={(id, minutes) =>
                                updateTaskMinutes.mutate({ id, minutes })
                              }
                              inputClassName="rounded-lg bg-[var(--surface-2)]"
                            />
                          </span>
                        )}
                      </div>
                      {t.status === "open" ? (
                        <button
                          type="button"
                          aria-label={`${t.title}を完了にする`}
                          disabled={completeTask.isPending}
                          onClick={() => completeTask.mutate({ id: t.id })}
                          className="mt-1.5 flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-full bg-[var(--mint)] font-extrabold text-[#07304a] disabled:opacity-50"
                        >
                          <StarIcon size={18} />
                          完了
                        </button>
                      ) : null}
                      {t.status === "open" ? (
                        <div className="mt-1.5 flex flex-wrap items-center gap-2">
                          {taskPhotos[t.id] ? (
                            <span className="flex items-center gap-2">
                              <span className="relative shrink-0">
                                <img
                                  src={`data:${taskPhotos[t.id]!.mimeType};base64,${taskPhotos[t.id]!.dataBase64}`}
                                  alt={`${t.title}につけたノートの写真`}
                                  className="h-11 w-11 rounded-lg object-cover"
                                />
                                <span
                                  aria-hidden="true"
                                  className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-[var(--mint)] text-xs font-extrabold text-white"
                                >
                                  ✓
                                </span>
                              </span>
                              <span className="text-sm font-extrabold text-[var(--mint)]">
                                写真OK！
                              </span>
                              <button
                                type="button"
                                aria-label={`${t.title}の写真を外す`}
                                onClick={() =>
                                  setTaskPhotos((prev) => {
                                    const next = { ...prev };
                                    delete next[t.id];
                                    return next;
                                  })
                                }
                                className="min-h-[36px] rounded-full bg-[var(--surface)] px-3 text-sm font-extrabold text-[var(--dim)]"
                              >
                                外す
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              aria-label={`${t.title}のカメラで撮る`}
                              disabled={completeTask.isPending}
                              onClick={() => {
                                photoTargetRef.current = t.id;
                                photoInputRef.current?.click();
                              }}
                              className="flex min-h-[36px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border-2 border-dashed border-[var(--pink)] bg-[var(--surface)] px-3 text-sm font-extrabold text-[var(--pink-deep)] disabled:opacity-50"
                            >
                              <CameraIcon size={17} />
                              カメラで撮る
                            </button>
                          )}
                          <button
                            type="button"
                            aria-label={`${t.title}を今日のリストから取り消す`}
                            disabled={removeTask.isPending}
                            onClick={() => removeTask.mutate(t.id)}
                            className="min-h-[36px] shrink-0 whitespace-nowrap rounded-full px-2 text-sm font-extrabold text-[var(--dim)] underline disabled:opacity-50"
                          >
                            取り消し
                          </button>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
                </>
              ) : null}
              {pendingPickTasks.length > 0 ? (
                <div className="mt-4">
                  <p className="text-sm font-extrabold text-[var(--dim)]">
                    保護者の確認待ち
                  </p>
                  <ul className="mt-2 space-y-2">
                    {pendingPickTasks.map((t) => (
                      <li
                        key={t.id}
                        style={subjectTint(t.subject)}
                        className="rounded-xl bg-[var(--surface)] px-3 py-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="font-extrabold leading-snug">
                              {taskHeadline(t)}
                            </p>
                            {taskComment(t) ? (
                              <p className="mt-0.5 text-xs font-bold text-[var(--dim)]">
                                {taskComment(t)}
                              </p>
                            ) : null}
                          </div>
                          <span className="shrink-0 rounded-full bg-[var(--gold)] px-2.5 py-0.5 text-xs font-extrabold text-[#4a3200]">
                            確認待ち
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1 text-xs font-bold text-[var(--dim)]">
                            <span>時間</span>
                            <TaskMinutesInput
                              taskId={t.id}
                              title={t.title}
                              minutes={t.minutes}
                              onCommit={(id, minutes) =>
                                updateTaskMinutes.mutate({ id, minutes })
                              }
                              inputClassName="rounded-lg bg-[var(--surface-2)]"
                            />
                          </div>
                          <button
                            type="button"
                            aria-label={`${t.title}の確認待ちを取り消す`}
                            disabled={removeTask.isPending}
                            onClick={() => removeTask.mutate(t.id)}
                            className="min-h-[40px] rounded-full bg-[var(--surface-2)] px-4 text-sm font-extrabold text-[var(--dim)] disabled:opacity-50"
                          >
                            取り消し
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {s.taskPool.some((p) => !pickedPoolIds.has(p.id)) ? (
                <div className="mt-3">
                  <p className="text-sm font-extrabold text-[var(--dim)]">
                    今日の分を選ぶ
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {s.taskPool
                      .filter((p) => !pickedPoolIds.has(p.id))
                      .map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          aria-label={`${p.title}を今日のリストに追加`}
                          disabled={pickTask.isPending}
                          onClick={() => pickTask.mutate(p.id)}
                          style={subjectTint(p.subject)}
                          className="min-h-[44px] rounded-full bg-[var(--surface)] px-4 font-bold text-[var(--text)] disabled:opacity-50"
                        >
                          ＋ {taskHeadline(p)}
                          <span className="ml-1 text-xs font-bold text-[var(--dim)]">
                            {taskComment(p) ?? ""}
                            {p.due_date
                              ? `${taskComment(p) ? " ・ " : ""}${dueInfo(p.due_date, today).text}`
                              : ""}
                          </span>
                        </button>
                      ))}
                  </div>
                </div>
              ) : null}
            </section>

            {/* Quiz score: a fixed section of its own, separate from
                tasks — entered only when there was a juku quiz. */}
            <section className="mt-8" aria-label="小テストの点数">
              <div className="flex items-center justify-between gap-2">
                <SectionTitle variant="happy" equip={subjectEquip(quizSubject)}>小テストの点数</SectionTitle>
                <HelpButton
                  label="小テストの点数の説明"
                  onClick={() =>
                    setHelp({
                      title: "小テストの点数",
                      body: (
                        <p>
                          小テストがあったときだけ点数を入れてね。カメラで撮ると自動で読み取ります。ポイントは承認後に入ります。
                        </p>
                      ),
                    })
                  }
                />
              </div>
              <div
                className="mt-3 flex flex-wrap gap-2"
                role="group"
                aria-label="小テストの教科"
              >
                {SUBJECTS.map((sub) => (
                  <button
                    key={sub}
                    type="button"
                    aria-pressed={quizSubject === sub}
                    aria-label={`小テストの教科：${sub}`}
                    onClick={() => {
                      setQuizSubject(sub);
                      setQuizMsg(null);
                      setQuizError(null);
                    }}
                    style={
                      quizSubject === sub ? undefined : subjectTint(sub)
                    }
                    className={`min-h-[44px] rounded-full px-4 font-extrabold ${
                      quizSubject === sub
                        ? "bg-[var(--pink-deep)] text-white"
                        : "bg-[var(--surface)] text-[var(--text)]"
                    }`}
                  >
                    {sub}
                  </button>
                ))}
              </div>
              {s.quizBonusRules.some((r) => r.subject === quizSubject) ? (
                <p className="mt-2 text-sm text-[var(--dim)]">
                  {quizSubject}は{" "}
                  {s.quizBonusRules
                    .filter((r) => r.subject === quizSubject)
                    .slice()
                    .sort((a, b) => a.minScore - b.minScore)
                    .map(
                      (r) => `${r.minScore}点以上で +${r.bonusPoints}ポイント`,
                    )
                    .join(" / ")}
                </p>
              ) : null}
              <input
                ref={quizPhotoInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                aria-label="小テストの写真"
                className="hidden"
                onChange={(e) => {
                  void onPickQuizPhoto(e.target.files?.[0]);
                  if (quizPhotoInputRef.current)
                    quizPhotoInputRef.current.value = "";
                }}
              />
              <button
                type="button"
                disabled={readQuiz.isPending}
                onClick={() => quizPhotoInputRef.current?.click()}
                className="mt-3 flex min-h-[48px] w-full items-center justify-center gap-2 rounded-full border-2 border-dashed border-[var(--pink)] bg-[var(--surface)] px-4 font-extrabold text-[var(--pink-deep)] disabled:opacity-50"
              >
                <CameraIcon size={20} />
                {readQuiz.isPending
                  ? "読み取り中…"
                  : "カメラで撮る"}
              </button>
              {quizPhoto ? (
                <div className="mt-2 flex items-center gap-3 rounded-xl border-2 border-[var(--mint)] bg-[var(--surface)] p-2.5">
                  <span className="relative shrink-0">
                    <img
                      src={`data:${quizPhoto.mimeType};base64,${quizPhoto.dataBase64}`}
                      alt="つけた小テストの写真のプレビュー"
                      className="h-14 w-14 rounded-lg object-cover"
                    />
                    <span
                      aria-hidden="true"
                      className="absolute -right-2 -top-2 flex h-6 w-6 items-center justify-center rounded-full bg-[var(--mint)] text-sm font-extrabold text-white"
                    >
                      ✓
                    </span>
                  </span>
                  <p className="text-sm font-extrabold text-[var(--mint)]">
                    写真OK！
                    <span className="mt-0.5 block font-bold text-[var(--dim)]">
                      {readQuiz.isPending
                        ? "点数を読み取り中…"
                        : "写真も保護者に届きます"}
                    </span>
                  </p>
                </div>
              ) : null}
              {quizReadMsg ? (
                <p className="mt-2 text-sm font-bold text-[var(--pink-deep)]">
                  {quizReadMsg}
                </p>
              ) : null}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <label className="flex min-h-[48px] items-center gap-1 rounded-full bg-[var(--surface)] px-4">
                  <input
                    {...FIELDS.logQuizScore.score}
                    type="number"
                    inputMode="numeric"
                    aria-label="小テストの点数"
                    value={quizScore ?? ""}
                    onChange={(e) => {
                      setQuizScore(
                        e.target.value === "" ? null : e.target.valueAsNumber,
                      );
                      setQuizMsg(null);
                    }}
                    className="w-20 bg-transparent text-base font-bold tabular-nums text-[var(--text)] outline-none"
                  />
                  <span className="text-sm font-bold text-[var(--dim)]">
                    点
                  </span>
                </label>
                {quizScore != null && Number.isFinite(quizScore) ? (
                  <span className="text-sm font-extrabold text-[var(--gold-text)]">
                    {quizPreviewPoints > 0
                      ? `+${quizPreviewPoints}ポイント！`
                      : "ポイントなし"}
                  </span>
                ) : null}
              </div>
              {quizError ? (
                <p className="mt-2 text-sm font-bold text-[var(--accent)]">
                  {quizError}
                </p>
              ) : null}
              {quizMsg ? (
                <p className="pop-in mt-2 rounded-xl bg-[var(--surface)] p-3 text-sm font-extrabold text-[var(--gold-text)]">
                  {quizMsg}
                </p>
              ) : null}
              <button
                type="button"
                aria-label="小テストの点数を記録する"
                disabled={logQuiz.isPending}
                onClick={() => {
                  if (
                    quizScore == null ||
                    !Number.isFinite(quizScore) ||
                    quizScore < 0 ||
                    quizScore > 100
                  ) {
                    setQuizError("点数を入れてね（0〜100点）");
                    return;
                  }
                  setQuizError(null);
                  logQuiz.mutate();
                }}
                className="mt-3 flex min-h-[48px] w-full items-center justify-center gap-1.5 rounded-full bg-[var(--pink)] font-extrabold text-[#4a1030] disabled:opacity-50"
              >
                <StarIcon size={18} />
                点数を記録する
              </button>
            </section>

            {/* Mock-exam deviation: a fixed section of its own, next
                to the quiz section — entered only when there was a
                mock exam. The report attaches as a photo or as the
                original PDF; either way the app reads the deviation
                for the chosen subject. */}
            <section className="mt-8" aria-label="模試の偏差値">
              <div className="flex items-center justify-between gap-2">
                <SectionTitle variant="happy" equip={subjectEquip(hensachiSubject)}>
                  模試の偏差値
                </SectionTitle>
                <HelpButton
                  label="模試の偏差値の説明"
                  onClick={() =>
                    setHelp({
                      title: "模試の偏差値",
                      body: (
                        <p>
                          模試があったときだけ偏差値を入れてね。成績表を撮るかPDFを選ぶと自動で読み取ります。ポイントは承認後に入ります。
                        </p>
                      ),
                    })
                  }
                />
              </div>
              <div
                className="mt-3 flex flex-wrap gap-2"
                role="group"
                aria-label="模試の教科"
              >
                {SUBJECTS.map((sub) => (
                  <button
                    key={sub}
                    type="button"
                    aria-pressed={hensachiSubject === sub}
                    aria-label={`模試の教科：${sub}`}
                    onClick={() => {
                      setHensachiSubject(sub);
                      setHensachiMsg(null);
                      setHensachiError(null);
                    }}
                    style={
                      hensachiSubject === sub ? undefined : subjectTint(sub)
                    }
                    className={`min-h-[44px] rounded-full px-4 font-extrabold ${
                      hensachiSubject === sub
                        ? "bg-[var(--pink-deep)] text-white"
                        : "bg-[var(--surface)] text-[var(--text)]"
                    }`}
                  >
                    {sub}
                  </button>
                ))}
              </div>
              {s.hensachiBonusRules.some((r) => r.subject === hensachiSubject) ? (
                <p className="mt-2 text-sm text-[var(--dim)]">
                  {hensachiSubject}は{" "}
                  {s.hensachiBonusRules
                    .filter((r) => r.subject === hensachiSubject)
                    .slice()
                    .sort((a, b) => a.minDeviation - b.minDeviation)
                    .map(
                      (r) =>
                        `偏差値${r.minDeviation}以上で +${r.bonusPoints}ポイント`,
                    )
                    .join(" / ")}
                </p>
              ) : null}
              <input
                ref={hensachiPhotoInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                aria-label="模試の成績表の写真"
                className="hidden"
                onChange={(e) => {
                  void onPickHensachiPhoto(e.target.files?.[0]);
                  if (hensachiPhotoInputRef.current)
                    hensachiPhotoInputRef.current.value = "";
                }}
              />
              <input
                ref={hensachiPdfInputRef}
                type="file"
                accept="application/pdf"
                aria-label="模試の成績表のPDF"
                className="hidden"
                onChange={(e) => {
                  void onPickHensachiPdf(e.target.files?.[0]);
                  if (hensachiPdfInputRef.current)
                    hensachiPdfInputRef.current.value = "";
                }}
              />
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={readHensachi.isPending}
                  onClick={() => hensachiPhotoInputRef.current?.click()}
                  className="flex min-h-[48px] flex-1 items-center justify-center gap-2 rounded-full border-2 border-dashed border-[var(--pink)] bg-[var(--surface)] px-4 font-extrabold text-[var(--pink-deep)] disabled:opacity-50"
                >
                  <CameraIcon size={20} />
                  {readHensachi.isPending
                    ? "読み取り中…"
                    : "カメラで撮る"}
                </button>
                <button
                  type="button"
                  disabled={readHensachi.isPending}
                  onClick={() => hensachiPdfInputRef.current?.click()}
                  className="flex min-h-[48px] flex-1 items-center justify-center gap-2 rounded-full border-2 border-dashed border-[var(--pink)] bg-[var(--surface)] px-4 font-extrabold text-[var(--pink-deep)] disabled:opacity-50"
                >
                  PDFを選ぶ
                </button>
              </div>
              {hensachiPhoto ? (
                <div className="mt-2 flex items-center gap-3 rounded-xl border-2 border-[var(--mint)] bg-[var(--surface)] p-2.5">
                  <span className="relative shrink-0">
                    <img
                      src={`data:${hensachiPhoto.mimeType};base64,${hensachiPhoto.dataBase64}`}
                      alt="つけた成績表の写真のプレビュー"
                      className="h-14 w-14 rounded-lg object-cover"
                    />
                    <span
                      aria-hidden="true"
                      className="absolute -right-2 -top-2 flex h-6 w-6 items-center justify-center rounded-full bg-[var(--mint)] text-sm font-extrabold text-white"
                    >
                      ✓
                    </span>
                  </span>
                  <p className="text-sm font-extrabold text-[var(--mint)]">
                    写真OK！
                    <span className="mt-0.5 block font-bold text-[var(--dim)]">
                      {readHensachi.isPending
                        ? "偏差値を読み取り中…"
                        : "写真も保護者に届きます"}
                    </span>
                  </p>
                </div>
              ) : null}
              {hensachiReportPdf ? (
                <div className="mt-2 flex items-center gap-3 rounded-xl border-2 border-[var(--mint)] bg-[var(--surface)] p-2.5">
                  <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)] text-sm font-extrabold text-[var(--pink-deep)]">
                    PDF
                  </span>
                  <p className="min-w-0 text-sm font-extrabold text-[var(--mint)]">
                    PDF OK！
                    <span className="mt-0.5 block truncate font-bold text-[var(--dim)]">
                      {readHensachi.isPending
                        ? "偏差値を読み取り中…"
                        : hensachiReportPdf.name}
                    </span>
                  </p>
                </div>
              ) : null}
              {hensachiReadMsg ? (
                <p className="mt-2 text-sm font-bold text-[var(--pink-deep)]">
                  {hensachiReadMsg}
                </p>
              ) : null}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <label className="flex min-h-[48px] items-center gap-1 rounded-full bg-[var(--surface)] px-4">
                  <span className="text-sm font-bold text-[var(--dim)]">
                    偏差値
                  </span>
                  <input
                    {...FIELDS.logHensachi.deviation}
                    type="number"
                    inputMode="decimal"
                    step={0.1}
                    aria-label="模試の偏差値"
                    value={hensachiValue ?? ""}
                    onChange={(e) => {
                      setHensachiValue(
                        e.target.value === "" ? null : e.target.valueAsNumber,
                      );
                      setHensachiMsg(null);
                    }}
                    className="w-20 bg-transparent text-base font-bold tabular-nums text-[var(--text)] outline-none"
                  />
                </label>
                {hensachiValue != null && Number.isFinite(hensachiValue) ? (
                  <span className="text-sm font-extrabold text-[var(--gold-text)]">
                    {hensachiPreviewPoints > 0
                      ? `+${hensachiPreviewPoints}ポイント入るよ！`
                      : "ボーナスなし（記録は残るよ）"}
                  </span>
                ) : null}
              </div>
              {hensachiError ? (
                <p className="mt-2 text-sm font-bold text-[var(--accent)]">
                  {hensachiError}
                </p>
              ) : null}
              {hensachiMsg ? (
                <p className="pop-in mt-2 rounded-xl bg-[var(--surface)] p-3 text-sm font-extrabold text-[var(--gold-text)]">
                  {hensachiMsg}
                </p>
              ) : null}
              <button
                type="button"
                aria-label="模試の偏差値を記録する"
                disabled={logHensachi.isPending}
                onClick={() => {
                  if (
                    hensachiValue == null ||
                    !Number.isFinite(hensachiValue) ||
                    hensachiValue < 0 ||
                    hensachiValue > 100
                  ) {
                    setHensachiError("偏差値を入れてね（0〜100）");
                    return;
                  }
                  setHensachiError(null);
                  logHensachi.mutate();
                }}
                className="mt-3 flex min-h-[48px] w-full items-center justify-center gap-1.5 rounded-full bg-[var(--pink)] font-extrabold text-[#4a1030] disabled:opacity-50"
              >
                <StarIcon size={18} />
                偏差値を記録する
              </button>
            </section>

            {/* Self-study room */}
            <section className="mt-6" aria-label="自習室">
              <div className="flex items-center justify-between gap-2">
                <SectionTitle variant="happy">自習室</SectionTitle>
                <HelpButton
                  label="自習室の説明"
                  onClick={() =>
                    setHelp({
                      title: "自習室",
                      body: (
                        <p>
                          いた時間を30分単位で記録してね。ポイントは承認後に入ります。
                        </p>
                      ),
                    })
                  }
                />
              </div>
              <div
                className="mt-3 flex flex-wrap items-center gap-2"
                role="group"
                aria-label="自習室にいた時間"
              >
                {ROOM_MINUTE_PRESETS.map((m) => (
                  <button
                    key={m}
                    type="button"
                    aria-pressed={roomCustom === "" && roomMinutes === m}
                    onClick={() => {
                      setRoomCustom("");
                      setRoomMinutes(m);
                    }}
                    className={`min-h-[44px] rounded-full px-4 text-base font-bold tabular-nums ${
                      roomCustom === "" && roomMinutes === m
                        ? "bg-[var(--mint)] text-[#07304a]"
                        : "bg-[var(--surface)] text-[var(--text)]"
                    }`}
                  >
                    {m}分
                  </button>
                ))}
                <label
                  className={`flex min-h-[44px] items-center gap-1 rounded-full px-4 ${
                    roomCustom !== ""
                      ? "bg-[var(--mint)] text-[#07304a]"
                      : "bg-[var(--surface)]"
                  }`}
                >
                  <input
                    {...FIELDS.logSelfStudyRoom.minutes}
                    type="number"
                    inputMode="numeric"
                    aria-label="自習室にいた時間を記入（分）"
                    placeholder="記入"
                    value={roomCustom}
                    onChange={(e) => {
                      setRoomCustom(e.target.value);
                      const v = e.target.valueAsNumber;
                      if (Number.isFinite(v)) setRoomMinutes(v);
                    }}
                    className="w-16 bg-transparent text-base font-bold tabular-nums text-[var(--text)] outline-none"
                  />
                  <span className="text-sm font-bold text-[var(--dim)]">
                    分
                  </span>
                </label>
              </div>
              <p className="mt-2 text-sm font-bold text-[var(--dim)]">
                約{roomPreview.base + roomPreview.bonus}ポイント
                {roomPreview.bonus > 0
                  ? `（基本${roomPreview.base}＋ボーナス${roomPreview.bonus}）`
                  : ""}
              </p>
              {roomError ? (
                <p className="mt-2 text-sm font-bold text-[var(--accent)]">
                  {roomError}
                </p>
              ) : null}
              {roomMsg ? (
                <p className="pop-in mt-2 rounded-xl bg-[var(--surface)] p-3 text-sm font-extrabold text-[var(--gold-text)]">
                  {roomMsg}
                </p>
              ) : null}
              <button
                type="button"
                disabled={logRoom.isPending}
                onClick={() => {
                  setRoomMsg(null);
                  setRoomError(null);
                  if (
                    !Number.isFinite(roomMinutes) ||
                    roomMinutes % 30 !== 0 ||
                    roomMinutes < 30 ||
                    roomMinutes > 360
                  ) {
                    setRoomError(
                      "30分単位・30〜360分で入れてね",
                    );
                    return;
                  }
                  logRoom.mutate();
                }}
                className="mt-3 flex min-h-[52px] w-full items-center justify-center gap-2 rounded-full bg-[var(--pink)] text-lg font-extrabold text-[#4a1030] disabled:opacity-50"
              >
                <Mascot size={34} animate={false} />
                自習室に行った！
              </button>
            </section>

            {/* History */}
            <section className="mt-8" aria-label="履歴">
              <SectionTitle>履歴</SectionTitle>
              {historySessions.length === 0 &&
              s.redemptions.length === 0 &&
              s.bonusGrants.length === 0 ? (
                <div className="mt-2 flex items-center gap-3 rounded-xl bg-[var(--surface)] p-3">
                  <Mascot size={56} variant="sleep" />
                  <p className="text-sm text-[var(--dim)]">
                    まだ記録がありません。
                  </p>
                </div>
              ) : (
                <ul className="mt-3 space-y-2">
                  {mergeHistory(
                    historySessions,
                    s.redemptions,
                    s.bonusGrants,
                  ).map((row) =>
                    row.kind === "study" ? (
                      <li
                        key={`s${row.session.id}`}
                        style={subjectTint(row.session.subject)}
                        className="flex items-center justify-between gap-3 rounded-xl bg-[var(--surface)] px-4 py-3"
                      >
                        <span className="flex items-center gap-3">
                          {row.session.proof_photo_url ? (
                            <img
                              src={row.session.proof_photo_url}
                              alt="勉強の写真"
                              className="h-11 w-11 shrink-0 rounded-lg object-cover"
                            />
                          ) : null}
                          <span className="font-bold">
                            {row.session.subject}
                            {sessionUnitLabel(row.session) ? (
                              <span className="ml-1">
                                ・{sessionUnitLabel(row.session)}
                              </span>
                            ) : null}
                            <span className="ml-2 text-sm font-bold text-[var(--dim)]">
                              {formatDay(row.session.local_date)} ・{" "}
                              {row.session.minutes}分
                              {row.session.target_minutes != null
                                ? `（目標 ${row.session.target_minutes}分）`
                                : ""}
                            </span>
                            {row.session.bonus_points > 0 ||
                            row.session.day_bonus_points > 0 ||
                            row.session.quiz_bonus_points > 0 ||
                            row.session.hensachi_bonus_points > 0 ||
                            row.session.handwriting_score != null ? (
                              <span className="mt-1 flex flex-wrap gap-1">
                                {row.session.day_bonus_points > 0 ? (
                                  <span className="inline-block rounded-full bg-[var(--gold)] px-2 py-0.5 text-xs font-extrabold text-[#4a3200]">
                                    {row.session.day_type === "weekend"
                                      ? "休日ボーナス"
                                      : "平日ボーナス"}{" "}
                                    +{row.session.day_bonus_points}
                                  </span>
                                ) : null}
                                {row.session.bonus_points > 0 ? (
                                  <span className="inline-block rounded-full bg-[var(--gold)] px-2 py-0.5 text-xs font-extrabold text-[#4a3200]">
                                    スピードボーナス +{row.session.bonus_points}
                                  </span>
                                ) : null}
                                {row.session.quiz_bonus_points > 0 ? (
                                  <span className="inline-block rounded-full bg-[var(--gold)] px-2 py-0.5 text-xs font-extrabold text-[#4a3200]">
                                    小テスト{row.session.quiz_score}点 +{row.session.quiz_bonus_points}
                                  </span>
                                ) : null}
                                {row.session.hensachi_bonus_points > 0 ? (
                                  <span className="inline-block rounded-full bg-[var(--gold)] px-2 py-0.5 text-xs font-extrabold text-[#4a3200]">
                                    偏差値{row.session.hensachi} +{row.session.hensachi_bonus_points}
                                  </span>
                                ) : null}
                                {row.session.handwriting_score != null ? (
                                  <HandwritingBadge
                                    score={row.session.handwriting_score}
                                    threshold={s.neatThreshold}
                                  />
                                ) : null}
                              </span>
                            ) : null}
                            {row.session.problems.length > 0 ? (
                              <span className="mt-1 block text-xs font-bold text-[var(--dim)]">
                                問題{row.session.problems.length}問：
                                {row.session.problems
                                  .map(
                                    (p) =>
                                      `${p.label} ${p.attempts}回目${
                                        p.outcome === "unsolved"
                                          ? "（まだ）"
                                          : p.outcome === "carry"
                                            ? "（翌日あり）"
                                            : ""
                                      }`,
                                  )
                                  .join("、")}
                              </span>
                            ) : null}
                          </span>
                        </span>
                        <span className="flex items-center gap-1 font-extrabold text-[var(--gold-text)]">
                          <StarIcon size={16} />+{row.session.points}
                        </span>
                      </li>
                    ) : row.kind === "bonus" ? (
                      <li
                        key={`b${row.grant.id}`}
                        className="flex items-center justify-between gap-3 rounded-xl bg-[var(--surface)] px-4 py-3"
                      >
                        <span className="font-bold">
                          {grantLabel(row.grant)}
                          <span className="ml-2 text-sm font-bold text-[var(--dim)]">
                            {formatDay(row.grant.local_date)}
                          </span>
                        </span>
                        <span className="flex items-center gap-1 font-extrabold text-[var(--gold-text)]">
                          <StarIcon size={16} />+{row.grant.points}
                        </span>
                      </li>
                    ) : (
                      <li
                        key={`r${row.redemption.id}`}
                        className="flex items-center justify-between rounded-xl bg-[var(--surface)] px-4 py-3"
                      >
                        <span className="font-bold">
                          Roblox
                          <span className="ml-2 text-sm font-bold text-[var(--dim)]">
                            {formatDay(
                              localKeyFromIso(row.redemption.created_at),
                            )}{" "}
                            ・ {row.redemption.game_minutes}分遊んだ
                          </span>
                        </span>
                        <span className="flex items-center gap-1 font-extrabold text-[var(--accent)]">
                          <StarIcon size={16} />-{row.redemption.points_spent}
                        </span>
                      </li>
                    ),
                  )}
                </ul>
              )}
            </section>
          </>
        ) : tab === "calendar" && childId != null ? (
          <>
            {/* Play timer: in the play/calendar tab, above the calendar
                (user requests 2026-11-28). */}
            <section className="mt-8" aria-label="Robloxで遊ぶ">
              <div className="flex items-center justify-between gap-2">
                <SectionTitle variant="star">Robloxで遊ぶ</SectionTitle>
                <HelpButton
                  label="Robloxで遊ぶの説明"
                  onClick={() =>
                    setHelp({
                      title: "Robloxで遊ぶ",
                      body: (
                        <p>
                          ゲーム1分＝{s.pointsPerGameMinute}ポイント。遊んだ分だけ減ります。時間が終わってもポイントがあれば自動延長（割増 +{s.extensionSurchargePercent}%）。
                          {s.hasPin
                            ? "スタートにはPINが必要です。"
                            : "保護者と一緒に押してね。"}
                        </p>
                      ),
                    })
                  }
                />
              </div>
              {s.activePlay ? (
                <PlayTimer
                  key={s.activePlay.id}
                  session={s.activePlay}
                  pointsPerGameMinute={s.pointsPerGameMinute}
                  anchorBalance={playAnchorBalance}
                  onAdd={(mins) =>
                    addPlayTime.mutate({ id: s.activePlay!.id, minutes: mins })
                  }
                  onMiss={() => missedCheck.mutate(s.activePlay!.id)}
                  onEnd={() => endPlay.mutate(s.activePlay!.id)}
                  addPending={addPlayTime.isPending}
                  endPending={endPlay.isPending}
                  error={playError}
                />
              ) : (
                <>
                  <div
                    className="mt-3 flex flex-wrap gap-2"
                    role="group"
                    aria-label="ゲーム時間"
                  >
                    {GAME_PRESETS.map((m) => (
                      <button
                        key={m}
                        type="button"
                        aria-pressed={gameMinutes === m}
                        onClick={() => setGameMinutes(m)}
                        className={`min-h-[44px] rounded-full px-4 text-base font-bold tabular-nums ${
                          gameMinutes === m
                            ? "bg-[var(--accent)] text-white"
                            : "bg-[var(--surface)] text-[var(--text)]"
                        }`}
                      >
                        {m}分
                      </button>
                    ))}
                    <label className="flex min-h-[44px] items-center gap-1 rounded-full bg-[var(--surface)] px-4">
                      <span className="text-sm font-bold text-[var(--dim)]">
                        その他
                      </span>
                      <input
                        {...FIELDS.startPlay.gameMinutes}
                        type="number"
                        inputMode="numeric"
                        aria-label="ゲーム時間（分）"
                        value={Number.isFinite(gameMinutes) ? gameMinutes : ""}
                        onChange={(e) =>
                          setGameMinutes(e.target.valueAsNumber)
                        }
                        className="w-16 bg-transparent text-base font-bold tabular-nums text-[var(--text)] outline-none"
                      />
                      <span className="text-sm font-bold text-[var(--dim)]">
                        分
                      </span>
                    </label>
                  </div>
                  <p className="mt-3 flex items-center gap-2 text-base font-bold">
                    <StarIcon size={20} />
                    {startCost}ポイント分遊べます
                    <span className="text-[var(--dim)]">
                      （残り{Math.max(0, s.balance - startCost)}）
                    </span>
                  </p>
                  {playError ? (
                    <p className="mt-2 text-sm font-bold text-[var(--accent)]">
                      {playError}
                    </p>
                  ) : null}
                  {justPlayed != null ? (
                    <div className="pop-in mt-3 rounded-xl bg-[var(--surface)] p-4 text-center">
                      <div className="flex justify-center">
                        <Mascot size={56} variant="happy" equip="crown" />
                      </div>
                      <p>
                        <span className="text-2xl font-extrabold text-[var(--accent)]">
                          Roblox {justPlayed.minutes}分
                        </span>
                        <span className="block font-extrabold">
                          遊んだよ！（{justPlayed.points}ポイント使用）
                        </span>
                      </p>
                    </div>
                  ) : null}
                  {showPlayPin ? (
                    <div className="mt-3">
                      <PinPad
                        label="保護者のPINを入力"
                        error={playError}
                        onCancel={() => setShowPlayPin(false)}
                        onDone={(pin) => startPlay.mutate(pin)}
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={startPlayFlow}
                      disabled={startPlay.isPending}
                      className="mt-3 flex min-h-[56px] w-full items-center justify-center gap-2 rounded-full bg-[var(--accent)] text-xl font-extrabold text-white disabled:opacity-50"
                    >
                      <StarIcon size={24} />
                      Roblox {gameMinutes}分 スタート！
                      <StarIcon size={24} />
                    </button>
                  )}
                </>
              )}
            </section>

            <CalendarView state={s} today={today} childId={childId} />
          </>

        ) : childId != null ? (
          <ParentArea
            key={childId}
            state={s}
            childId={childId}
            childName={currentChild?.name ?? ""}
            childList={childList}
            onSelectChild={selectChild}
            pendingSessions={pendingSessions}
            onApprove={(id, pin, carryToTomorrow) =>
              approve.mutate({ id, pin, carryToTomorrow })
            }
            onReject={(id, pin) => reject.mutate({ id, pin })}
            onScore={(id, photo, pin) => scoreHw.mutate({ id, photo, pin })}
            scorePending={scoreHw.isPending}
            approvePending={approve.isPending}
            rejectPending={reject.isPending}
            today={today}
          />
        ) : null}
      </main>
      {help ? <HelpModal help={help} onClose={() => setHelp(null)} /> : null}
    </div>
    </CharacterContext.Provider>
  );
}

type HistoryRow =
  | { kind: "study"; at: string; session: Session }
  | {
      kind: "game";
      at: string;
      redemption: State["redemptions"][number];
    }
  | {
      kind: "bonus";
      at: string;
      grant: State["bonusGrants"][number];
    };

function mergeHistory(
  sessions: Session[],
  redemptions: State["redemptions"],
  grants: State["bonusGrants"],
): HistoryRow[] {
  const rows: HistoryRow[] = [
    ...sessions.map(
      (session): HistoryRow => ({
        kind: "study",
        at: session.created_at,
        session,
      }),
    ),
    ...redemptions.map(
      (redemption): HistoryRow => ({
        kind: "game",
        at: redemption.created_at,
        redemption,
      }),
    ),
    ...grants.map(
      (grant): HistoryRow => ({
        kind: "bonus",
        at: grant.created_at,
        grant,
      }),
    ),
  ];
  return rows.sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 30);
}

const WEEKDAY_NAMES = ["日", "月", "火", "水", "木", "金", "土"];

function formatClock(totalSec: number): string {
  const m = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

type PlaySessionData = NonNullable<State["activePlay"]>;

// Live play timer: points drain as minutes pass; past the purchased
// time the session auto-extends at the surcharge rate until the balance
// runs out (then it ends itself). A check button pops up at random
// intervals and must be tapped within 30 seconds, or the parent
// component charges the missed-check penalty.
function PlayTimer({
  session,
  pointsPerGameMinute: rate,
  anchorBalance,
  onAdd,
  onMiss,
  onEnd,
  addPending,
  endPending,
  error,
}: {
  session: PlaySessionData;
  pointsPerGameMinute: number;
  anchorBalance: number;
  onAdd: (minutes: number) => void;
  onMiss: () => void;
  onEnd: () => void;
  addPending: boolean;
  endPending: boolean;
  error: string | null;
}) {
  const [help, setHelp] = useState<HelpContent | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [deadline, setDeadline] = useState<number | null>(null);
  const [missedNotice, setMissedNotice] = useState(false);
  const timerRef = useRef<number | null>(null);
  const endedRef = useRef(false);
  const onMissRef = useRef(onMiss);
  onMissRef.current = onMiss;
  const onEndRef = useRef(onEnd);
  onEndRef.current = onEnd;

  useEffect(() => {
    const iv = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => window.clearInterval(iv);
  }, []);

  const scheduleCheck = useCallback(() => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(
      () => {
        setMissedNotice(false);
        setDeadline(Date.now() + 30000);
      },
      60000 + Math.random() * 120000,
    );
  }, []);

  useEffect(() => {
    scheduleCheck();
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, [scheduleCheck]);

  const startedAt = useMemo(
    () => new Date(session.started_at).getTime(),
    [session.started_at],
  );
  const elapsedSec = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  const elapsedMin = Math.floor(elapsedSec / 60);
  const purchasedMin = session.initial_minutes + session.added_minutes;
  const baseMin = Math.min(elapsedMin, purchasedMin);
  const overtimeMin = Math.max(0, elapsedMin - purchasedMin);
  const overtimeCost = Math.floor(
    (overtimeMin * rate * (100 + session.surcharge_percent)) / 100,
  );
  const premium = session.added_cost - session.added_minutes * rate;
  const spent =
    baseMin * rate + overtimeCost + premium + session.penalty_points;
  const remainingBalance = anchorBalance - spent;
  const remainingSec = purchasedMin * 60 - elapsedSec;
  const overtime = remainingSec < 0;

  useEffect(() => {
    if (deadline != null && nowMs > deadline) {
      setDeadline(null);
      setMissedNotice(true);
      onMissRef.current();
      scheduleCheck();
    }
  }, [deadline, nowMs, scheduleCheck]);

  useEffect(() => {
    if (remainingBalance <= 0 && !endedRef.current) {
      endedRef.current = true;
      onEndRef.current();
    }
  }, [remainingBalance]);

  const checkLeftSec =
    deadline != null ? Math.max(0, Math.ceil((deadline - nowMs) / 1000)) : null;

  return (
    <div className="mt-3 rounded-[var(--radius)] border-2 border-[var(--accent)] bg-[var(--surface)] p-4">
      <div className="flex justify-center">
        <Mascot size={58} variant="star" />
      </div>
      <p className="text-center text-sm font-extrabold text-[var(--accent)]">
        {overtime ? "自動延長中" : "プレイ中"}
      </p>
      <p className="mt-1 text-center text-5xl font-extrabold tabular-nums leading-none">
        {overtime ? `+${formatClock(-remainingSec)}` : formatClock(remainingSec)}
      </p>
      <p className="mt-2 text-center text-sm font-bold text-[var(--dim)]">
        {overtime
          ? `買った時間は終了。自動延長中（割増 +${session.surcharge_percent}%）`
          : `買った時間 ${purchasedMin}分。終わっても自動で延長されます`}
      </p>
      <div className="mt-3 grid grid-cols-2 gap-2 text-center">
        <div className="rounded-xl bg-[var(--surface-2)] px-2 py-2">
          <p className="text-xl font-extrabold tabular-nums text-[var(--accent)]">
            {spent}
            <span className="text-sm"> pt</span>
          </p>
          <p className="text-xs font-bold text-[var(--dim)]">使ったポイント</p>
        </div>
        <div className="rounded-xl bg-[var(--surface-2)] px-2 py-2">
          <p className="text-xl font-extrabold tabular-nums">
            {Math.max(0, remainingBalance)}
            <span className="text-sm"> pt</span>
          </p>
          <p className="text-xs font-bold text-[var(--dim)]">残りポイント</p>
        </div>
      </div>
      {session.penalty_points > 0 ? (
        <p className="mt-2 text-center text-sm font-bold text-[var(--accent)]">
          見逃しペナルティ 合計 -{session.penalty_points}
        </p>
      ) : null}
      {deadline != null ? (
        <button
          type="button"
          aria-label={`チェックボタン（あと${checkLeftSec}秒）`}
          onClick={() => {
            setDeadline(null);
            scheduleCheck();
          }}
          className="pop-in mt-3 min-h-[64px] w-full rounded-full bg-[var(--gold)] text-xl font-extrabold text-[#4a3200]"
        >
          ★ 押してね！（あと{checkLeftSec}秒）
        </button>
      ) : null}
      {missedNotice ? (
        <p className="mt-3 rounded-xl bg-[var(--surface-2)] p-3 text-center text-sm font-extrabold text-[var(--accent)]">
          見逃しペナルティ -{rate}ポイント
        </p>
      ) : null}
      <div className="mt-4 flex items-center justify-between gap-2">
        <p className="text-sm font-extrabold">時間を追加する</p>
        <HelpButton
          label="時間を追加するの説明"
          onClick={() =>
            setHelp({
              title: "時間を追加する",
              body: (
                <p>
                  5分以上の追加は割増 +{session.surcharge_percent}%。
                </p>
              ),
            })
          }
        />
      </div>
      <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="時間を追加">
        {[1, 3, 5, 10].map((m) => {
          const cost =
            m * rate +
            (m >= 5 ? Math.ceil((m * rate * session.surcharge_percent) / 100) : 0);
          return (
            <button
              key={m}
              type="button"
              aria-label={`${m}分追加（${cost}ポイント）`}
              disabled={addPending}
              onClick={() => onAdd(m)}
              className="min-h-[44px] rounded-full bg-[var(--surface-2)] px-4 font-extrabold text-[var(--text)] disabled:opacity-50"
            >
              +{m}分
              <span className="ml-1 text-xs font-bold text-[var(--dim)]">
                {cost}pt
              </span>
            </button>
          );
        })}
      </div>
      {error ? (
        <p className="mt-2 text-sm font-bold text-[var(--accent)]">{error}</p>
      ) : null}
      <button
        type="button"
        onClick={onEnd}
        disabled={endPending}
        className="mt-4 min-h-[52px] w-full rounded-full bg-[var(--accent)] text-lg font-extrabold text-white disabled:opacity-50"
      >
        終わる
      </button>
      {help ? <HelpModal help={help} onClose={() => setHelp(null)} /> : null}
    </div>
  );
}

function ymd(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function CalendarView({
  state: s,
  today,
  childId,
}: {
  state: State;
  today: string;
  childId: number;
}) {
  const start = useMemo(() => new Date(`${today}T00:00:00`), [today]);
  const [cursor, setCursor] = useState({
    year: start.getFullYear(),
    month: start.getMonth() + 1,
  });
  const [selected, setSelected] = useState<string>(today);
  const [help, setHelp] = useState<HelpContent | null>(null);

  const byDate = useMemo(() => {
    const map = new Map<string, State["calendar"][number]>();
    for (const c of s.calendar) map.set(c.date, c);
    return map;
  }, [s.calendar]);

  const detail = useQuery({
    queryKey: ["calendarDay", childId, selected],
    queryFn: () => api.getCalendarDay({ date: selected, childId }),
  });

  const monthPrefix = `${cursor.year}-${String(cursor.month).padStart(2, "0")}`;
  const monthTotals = s.calendar
    .filter((c) => c.date.startsWith(monthPrefix))
    .reduce(
      (acc, c) => ({
        earned: acc.earned + c.earned_points,
        spent: acc.spent + c.spent_points,
      }),
      { earned: 0, spent: 0 },
    );

  const firstDow = new Date(cursor.year, cursor.month - 1, 1).getDay();
  const daysInMonth = new Date(cursor.year, cursor.month, 0).getDate();
  const cells: (string | null)[] = [
    ...Array<null>(firstDow).fill(null),
    ...Array.from({ length: daysInMonth }, (_, i) =>
      ymd(cursor.year, cursor.month, i + 1),
    ),
  ];

  const moveMonth = (delta: number) => {
    setCursor((c) => {
      const d = new Date(c.year, c.month - 1 + delta, 1);
      return { year: d.getFullYear(), month: d.getMonth() + 1 };
    });
  };

  const sel = byDate.get(selected);
  const selDate = new Date(`${selected}T00:00:00`);
  const selKind = dayKindOf(selected);
  const selKindLabel =
    selKind === "holiday"
      ? "祝日"
      : selKind === "sunday"
        ? "日曜"
        : selKind === "saturday"
          ? "土曜"
          : "";

  const kindTextClass = (key: string) => {
    const kind = dayKindOf(key);
    if (kind === "sunday" || kind === "holiday")
      return "text-[var(--pink-deep)]";
    if (kind === "saturday") return "text-[var(--mint)]";
    return "text-[var(--text)]";
  };

  return (
    <section className="mt-5" aria-label="ポイントカレンダー">
      <div className="flex items-center justify-between">
        <button
          type="button"
          aria-label="前の月"
          onClick={() => moveMonth(-1)}
          className="min-h-[44px] rounded-full bg-[var(--surface)] px-4 font-extrabold text-[var(--dim)]"
        >
          ← 前の月
        </button>
        <h2 className="text-lg font-extrabold">
          {cursor.year}年{cursor.month}月
        </h2>
        <button
          type="button"
          aria-label="次の月"
          onClick={() => moveMonth(1)}
          className="min-h-[44px] rounded-full bg-[var(--surface)] px-4 font-extrabold text-[var(--dim)]"
        >
          次の月 →
        </button>
      </div>
      <p className="mt-2 text-center text-sm font-bold text-[var(--dim)]">
        獲得{" "}
        <span className="text-[var(--gold-text)]">+{monthTotals.earned}</span>{" "}
        / 消費 <span className="text-[var(--accent)]">-{monthTotals.spent}</span>{" "}
        ポイント
      </p>
      <div className="mt-3 rounded-[var(--radius)] border-2 border-[var(--border)] bg-[var(--surface)] p-3">
        <div className="grid grid-cols-7 text-center text-xs font-extrabold">
          {WEEKDAY_NAMES.map((w, i) => (
            <span
              key={w}
              className={
                i === 0
                  ? "text-[var(--pink-deep)]"
                  : i === 6
                    ? "text-[var(--mint)]"
                    : "text-[var(--dim)]"
              }
            >
              {w}
            </span>
          ))}
        </div>
        <div className="mt-1 grid grid-cols-7 gap-1">
          {cells.map((key, i) =>
            key === null ? (
              <span key={`blank-${i}`} />
            ) : (
              <button
                key={key}
                type="button"
                aria-label={`${cursor.month}月${Number(key.slice(8))}日${
                  byDate.get(key)
                    ? `：獲得${byDate.get(key)?.earned_points ?? 0}ポイント、消費${byDate.get(key)?.spent_points ?? 0}ポイント`
                    : ""
                }`}
                aria-pressed={selected === key}
                onClick={() => setSelected(key)}
                className={`flex min-h-[52px] flex-col items-center rounded-lg px-0.5 py-1 ${
                  selected === key
                    ? "bg-[var(--surface-2)] ring-2 ring-[var(--pink-deep)]"
                    : "active:bg-[var(--surface-2)]"
                }`}
              >
                <span
                  className={`text-sm font-extrabold tabular-nums ${kindTextClass(key)} ${
                    key === today ? "underline decoration-2 underline-offset-2" : ""
                  }`}
                >
                  {Number(key.slice(8))}
                </span>
                {byDate.get(key)?.earned_points ? (
                  <span className="text-[11px] font-extrabold tabular-nums leading-tight text-[var(--gold-text)]">
                    +{byDate.get(key)?.earned_points}
                  </span>
                ) : null}
                {byDate.get(key)?.spent_points ? (
                  <span className="text-[11px] font-extrabold tabular-nums leading-tight text-[var(--accent)]">
                    -{byDate.get(key)?.spent_points}
                  </span>
                ) : null}
              </button>
            ),
          )}
        </div>
        <div className="mt-2 flex justify-end">
          <HelpButton
            label="カレンダーの説明"
            onClick={() =>
              setHelp({
                title: "カレンダー",
                body: (
                  <p>
                    <span className="font-extrabold text-[var(--gold-text)]">+数字</span>
                    はその日にゲットしたポイント、
                    <span className="font-extrabold text-[var(--accent)]">-数字</span>
                    はRobloxで使ったポイント。日付をタップで中身が見られます。
                  </p>
                ),
              })
            }
          />
        </div>
      </div>

      <div className="mt-4">
        <h3 className="text-base font-extrabold">
          {selDate.getMonth() + 1}月{selDate.getDate()}日（
          {WEEKDAY_NAMES[selDate.getDay()]}）
          {selKindLabel ? (
            <span className="ml-2 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-xs font-extrabold text-[var(--pink-deep)]">
              {selKindLabel}
            </span>
          ) : null}
          {selected === today ? (
            <span className="ml-2 text-sm font-bold text-[var(--dim)]">
              今日
            </span>
          ) : null}
        </h3>
        <div className="mt-2 grid grid-cols-2 gap-2 text-center">
          <div className="rounded-xl bg-[var(--surface)] px-2 py-3">
            <p className="text-xl font-extrabold tabular-nums text-[var(--gold-text)]">
              +{sel?.earned_points ?? 0}
              <span className="text-sm"> pt</span>
            </p>
            <p className="text-xs font-bold text-[var(--dim)]">
              獲得・勉強{sel?.study_minutes ?? 0}分
            </p>
          </div>
          <div className="rounded-xl bg-[var(--surface)] px-2 py-3">
            <p className="text-xl font-extrabold tabular-nums text-[var(--accent)]">
              -{sel?.spent_points ?? 0}
              <span className="text-sm"> pt</span>
            </p>
            <p className="text-xs font-bold text-[var(--dim)]">
              消費・ゲーム{sel?.game_minutes ?? 0}分
            </p>
          </div>
        </div>
        {detail.isPending ? (
          <p className="mt-3 text-sm text-[var(--dim)]">よみこみ中…</p>
        ) : detail.error || !detail.data ? (
          <p className="mt-3 text-sm font-bold text-[var(--accent)]">
            読み込めませんでした
          </p>
        ) : detail.data.sessions.length === 0 &&
          detail.data.redemptions.length === 0 &&
          detail.data.bonuses.length === 0 ? (
          <p className="mt-3 text-sm text-[var(--dim)]">
            記録なし
          </p>
        ) : (
          <ul className="mt-3 space-y-2">
            {detail.data.sessions.map((sess) => (
              <li
                key={`cs${sess.id}`}
                style={subjectTint(sess.subject)}
                className="flex items-center justify-between gap-3 rounded-xl bg-[var(--surface)] px-4 py-3"
              >
                <span className="font-bold">
                  {sess.subject}
                  {sessionUnitLabel(sess) ? (
                    <span className="ml-1">・{sessionUnitLabel(sess)}</span>
                  ) : null}
                  <span className="ml-2 text-sm font-bold text-[var(--dim)]">
                    {sess.minutes}分
                  </span>
                  {sess.day_bonus_points > 0 ||
                  sess.quiz_bonus_points > 0 ||
                  sess.hensachi_bonus_points > 0 ? (
                    <span className="mt-1 flex flex-wrap gap-1">
                      {sess.day_bonus_points > 0 ? (
                        <span className="inline-block rounded-full bg-[var(--gold)] px-2 py-0.5 text-xs font-extrabold text-[#4a3200]">
                          ボーナス +{sess.day_bonus_points}
                        </span>
                      ) : null}
                      {sess.quiz_bonus_points > 0 ? (
                        <span className="inline-block rounded-full bg-[var(--gold)] px-2 py-0.5 text-xs font-extrabold text-[#4a3200]">
                          小テスト{sess.quiz_score}点 +{sess.quiz_bonus_points}
                        </span>
                      ) : null}
                      {sess.hensachi_bonus_points > 0 ? (
                        <span className="inline-block rounded-full bg-[var(--gold)] px-2 py-0.5 text-xs font-extrabold text-[#4a3200]">
                          偏差値{sess.hensachi} +{sess.hensachi_bonus_points}
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                </span>
                <span className="flex items-center gap-1 font-extrabold text-[var(--gold-text)]">
                  <StarIcon size={16} />+{sess.points}
                </span>
              </li>
            ))}
            {detail.data.bonuses.map((g) => (
              <li
                key={`cb${g.id}`}
                className="flex items-center justify-between rounded-xl bg-[var(--surface)] px-4 py-3"
              >
                <span className="font-bold">{grantLabel(g)}</span>
                <span className="flex items-center gap-1 font-extrabold text-[var(--gold-text)]">
                  <StarIcon size={16} />+{g.points}
                </span>
              </li>
            ))}
            {detail.data.redemptions.map((r) => (
              <li
                key={`cr${r.id}`}
                className="flex items-center justify-between rounded-xl bg-[var(--surface)] px-4 py-3"
              >
                <span className="font-bold">
                  Roblox
                  <span className="ml-2 text-sm font-bold text-[var(--dim)]">
                    {r.game_minutes}分遊んだ
                  </span>
                </span>
                <span className="flex items-center gap-1 font-extrabold text-[var(--accent)]">
                  <StarIcon size={16} />-{r.points_spent}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {help ? <HelpModal help={help} onClose={() => setHelp(null)} /> : null}
    </section>
  );
}

function ParentArea({
  state: s,
  childId,
  childName,
  childList,
  onSelectChild,
  pendingSessions,
  onApprove,
  onReject,
  onScore,
  scorePending,
  approvePending,
  rejectPending,
  today,
}: {
  state: State;
  childId: number;
  childName: string;
  childList: ChildSummary[];
  onSelectChild: (id: number) => void;
  pendingSessions: Session[];
  onApprove: (id: number, pin?: string, carryToTomorrow?: boolean) => void;
  onReject: (id: number, pin?: string) => void;
  onScore: (
    id: number,
    photo: { dataBase64: string; mimeType: string },
    pin?: string,
  ) => void;
  scorePending: boolean;
  approvePending: boolean;
  rejectPending: boolean;
  today: string;
}) {
  const queryClient = useQueryClient();
  const [unlocked, setUnlocked] = useState(!s.hasPin);
  const [pin, setPin] = useState<string | undefined>(undefined);
  const [pinError, setPinError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [rescoringId, setRescoringId] = useState<number | null>(null);
  const [rescoreError, setRescoreError] = useState<string | null>(null);
  // Per pending session: the parent's choice to also put the same
  // task on tomorrow's list when approving (the child's old
  // "本日完了（翌日あり）" decision, moved to approval time).
  const [carryTomorrow, setCarryTomorrow] = useState<
    Record<number, boolean>
  >({});
  // Photo/points check gate for approvals: a session WITH a proof
  // photo can only be approved after the parent has opened the photo
  // in the check sub-screen and confirmed the points there. A session
  // WITHOUT a photo is approved/rejected as usual, with no note
  // shown about the missing photo.
  const [photoChecked, setPhotoChecked] = useState<Record<number, boolean>>(
    {},
  );
  const [viewingSession, setViewingSession] = useState<Session | null>(null);
  // Registered-task text editing, inline in the pick list row via its
  // 更新 button: edits the pool task itself (title + deadline).
  const [editingPoolId, setEditingPoolId] = useState<number | null>(null);
  const [editPoolTitle, setEditPoolTitle] = useState("");
  const [editPoolDue, setEditPoolDue] = useState("");
  const [poolEditError, setPoolEditError] = useState<string | null>(null);

  const startRescore = (sess: Session) => {
    if (!sess.proof_photo_url) return;
    const url = sess.proof_photo_url;
    setActionError(null);
    setRescoreError(null);
    setRescoringId(sess.id);
    void (async () => {
      try {
        const photo = await urlToPhoto(url);
        onScore(sess.id, photo, pin);
      } catch {
        setRescoreError("写真が読み込めませんでした");
      } finally {
        setRescoringId(null);
      }
    })();
  };

  const [studyRate, setStudyRate] = useState(s.studyMinutesPerPoint);
  const [gameRate, setGameRate] = useState(s.pointsPerGameMinute);
  const [weekdayPercent, setWeekdayPercent] = useState(s.weekdayBonusPercent);
  const [weekendPercent, setWeekendPercent] = useState(s.weekendBonusPercent);
  const [weekdayDeadline, setWeekdayDeadline] = useState(
    s.weekdayBonusDeadline ?? "",
  );
  const [weekendDeadline, setWeekendDeadline] = useState(
    s.weekendBonusDeadline ?? "",
  );
  const [surchargePercent, setSurchargePercent] = useState(
    s.extensionSurchargePercent,
  );
  const [morningSurchargePercent, setMorningSurchargePercent] = useState<
    number | null
  >(s.weekdayMorningExtensionSurchargePercent);
  const [morningStart, setMorningStart] = useState(s.morningStartHour);
  const [morningEnd, setMorningEnd] = useState(s.morningEndHour);
  const [neatThreshold, setNeatThreshold] = useState(s.neatThreshold);
  const [subjectBonus, setSubjectBonus] = useState(
    s.subjectCompleteBonusPoints,
  );
  const [allDayBonus, setAllDayBonus] = useState(s.allCompleteBonusPoints);
  const [quizRules, setQuizRules] = useState<QuizRule[]>(s.quizBonusRules);
  const [hensachiRules, setHensachiRules] = useState<HensachiRule[]>(
    s.hensachiBonusRules,
  );
  const [jukuSchedule, setJukuSchedule] = useState<
    Record<string, number[]>
  >(s.jukuSchedule);
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);
  const [newPin, setNewPin] = useState("");
  const [pinMsg, setPinMsg] = useState<string | null>(null);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["state"] });
    void queryClient.invalidateQueries({ queryKey: ["children"] });
    void queryClient.invalidateQueries({ queryKey: ["calendarDay"] });
  };

  const updateSettings = useMutation({
    mutationFn: async () =>
      await api.updateSettings({
        childId,
        studyMinutesPerPoint: studyRate,
        pointsPerGameMinute: gameRate,
        weekdayBonusPercent: weekdayPercent,
        weekendBonusPercent: weekendPercent,
        weekdayBonusDeadline: weekdayDeadline === "" ? null : weekdayDeadline,
        weekendBonusDeadline: weekendDeadline === "" ? null : weekendDeadline,
        subjectCompleteBonusPoints: subjectBonus,
        allCompleteBonusPoints: allDayBonus,
        // Speed-bonus tiers are no longer editable (their only input
        // path was the removed free-form log); the stored values are
        // sent back unchanged.
        speedBonusTiers: s.speedBonusTiers,
        extensionSurchargePercent: surchargePercent,
        weekdayMorningExtensionSurchargePercent: morningSurchargePercent,
        morningStartHour: morningStart,
        morningEndHour: morningEnd,
        neatThreshold,
        quizBonusRules: quizRules,
        hensachiBonusRules: hensachiRules,
        jukuSchedule,
        pin,
      }),
    onSuccess: () => {
      setSettingsMsg("保存しました");
      setActionError(null);
      invalidate();
    },
    onError: (e) => setSettingsMsg(e.message),
  });

  const setPinMutation = useMutation({
    mutationFn: async (np: string | null) =>
      await api.setPin({ newPin: np, currentPin: pin }),
    onSuccess: (_res, np) => {
      setPinMsg(np ? "PINを設定しました" : "PINを解除しました");
      setNewPin("");
      if (np) setPin(np);
      else {
        setPin(undefined);
        setUnlocked(true);
      }
      invalidate();
    },
    onError: (e) => setPinMsg(e.message),
  });

  // Data export for the move to the new system: the server builds the
  // whole database as one JSON document; here it is re-parsed as a
  // validity check, then downloaded as
  // minna-benkyo-points-export.json.
  const [exportMsg, setExportMsg] = useState<string | null>(null);
  const exportMutation = useMutation({
    mutationFn: async () => await api.exportData({ pin }),
    onSuccess: (res) => {
      let valid = true;
      try {
        JSON.parse(res.json);
      } catch {
        valid = false;
      }
      if (!valid) {
        setExportMsg("JSONの検証に失敗しました");
        return;
      }
      const blob = new Blob([res.json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      const total = Object.values(res.counts).reduce((n, c) => n + c, 0);
      setExportMsg(`ダウンロードしました（全${total}件・JSON検証OK）`);
    },
    onError: (e) => setExportMsg(e.message),
  });

  const [poolTitle, setPoolTitle] = useState("");
  const [poolSubject, setPoolSubject] = useState<string>("国語");
  const [poolUnit, setPoolUnit] = useState("");
  const [poolRangeFrom, setPoolRangeFrom] = useState<number | null>(null);
  const [poolRangeTo, setPoolRangeTo] = useState<number | null>(null);
  const [poolRound, setPoolRound] = useState(1);
  const [poolDue, setPoolDue] = useState("");
  const [taskMgrMsg, setTaskMgrMsg] = useState<string | null>(null);
  // Sub-screen showing how pool-task registration works.
  const [poolHelpOpen, setPoolHelpOpen] = useState(false);
  // Sub-screen with explanatory text, opened from a 「説明」 button.
  const [help, setHelp] = useState<HelpContent | null>(null);
  // Checklist for bulk-approving the child's own picks: every pending
  // pick is checked by default; the parent unchecks the ones to hold.
  const [pickChecks, setPickChecks] = useState<Record<number, boolean>>({});
  // Preview of the deadline the server will auto-set for a pool task
  // whose 期限 is left blank: the selected subject's next juku day.
  const poolAutoDue = nextJukuDateKey(
    today,
    s.jukuSchedule[poolSubject] ?? [],
  );

  const addPool = useMutation({
    mutationFn: async () =>
      await api.addPoolTask({
        childId,
        title: poolTitle.trim(),
        subject: poolSubject,
        ...(poolUnit
          ? {
              unit: poolUnit,
              ...(poolRangeFrom != null &&
              Number.isFinite(poolRangeFrom)
                ? { rangeFrom: poolRangeFrom }
                : {}),
              ...(poolRangeTo != null && Number.isFinite(poolRangeTo)
                ? { rangeTo: poolRangeTo }
                : {}),
              ...(unitKind(poolUnit) === "round"
                ? {
                    round:
                      Number.isFinite(poolRound) && poolRound >= 1
                        ? Math.floor(poolRound)
                        : 1,
                  }
                : {}),
            }
          : {}),
        ...(poolDue ? { dueDate: poolDue } : {}),
        pin,
      }),
    onSuccess: () => {
      setPoolTitle("");
      setPoolUnit("");
      setPoolRangeFrom(null);
      setPoolRangeTo(null);
      setPoolRound(1);
      setPoolDue("");
      setTaskMgrMsg("登録しました");
      invalidate();
    },
    onError: (e) => setTaskMgrMsg(e.message),
  });
  const deletePool = useMutation({
    mutationFn: async (id: number) => await api.deletePoolTask({ id, pin }),
    onSuccess: () => invalidate(),
    onError: (e) => setTaskMgrMsg(e.message),
  });
  const deleteDaily = useMutation({
    mutationFn: async (id: number) => await api.deleteDailyTask({ id, pin }),
    onSuccess: () => invalidate(),
    onError: (e) => setTaskMgrMsg(e.message),
  });
  const approvePicks = useMutation({
    mutationFn: async (ids: number[]) =>
      await api.approveDailyTasks({ ids, pin }),
    onSuccess: (res) => {
      setPickChecks({});
      setTaskMgrMsg(
        res.approved > 0
          ? `${res.approved}件を承認して今日のリストに入れました`
          : "承認するタスクなし",
      );
      invalidate();
    },
    onError: (e) => setTaskMgrMsg(e.message),
  });
  // List-based selection: pool tasks checked in the registered-task list
  // are added to today's list in one go.
  const [selectedPoolIds, setSelectedPoolIds] = useState<number[]>([]);
  // Per-pick edits: while a pool task is checked for today, its deadline
  // and comment (title) can be adjusted for today's copy only; the
  // registered pool task keeps its own values. Entries are seeded from
  // the pool task when it is first checked (or first edited).
  const [pickEdits, setPickEdits] = useState<
    Record<number, { title: string; dueDate: string }>
  >({});
  const togglePoolSelection = (p: {
    id: number;
    title: string;
    due_date: string | null;
  }) => {
    setSelectedPoolIds((prev) =>
      prev.includes(p.id)
        ? prev.filter((x) => x !== p.id)
        : [...prev, p.id],
    );
    setPickEdits((prev) =>
      prev[p.id]
        ? prev
        : { ...prev, [p.id]: { title: p.title, dueDate: p.due_date ?? "" } },
    );
  };
  const pickSelected = useMutation({
    mutationFn: async () =>
      await api.pickTasksForToday({
        childId,
        poolIds: selectedPoolIds,
        localDate: today,
        edits: selectedPoolIds.map((id) => {
          const p = s.taskPool.find((t) => t.id === id);
          const e = pickEdits[id];
          return {
            poolId: id,
            title: (e?.title ?? p?.title ?? "").trim(),
            dueDate: (e?.dueDate ?? p?.due_date ?? "") || null,
          };
        }),
        pin,
      }),
    onSuccess: (res) => {
      setSelectedPoolIds([]);
      setPickEdits({});
      setTaskMgrMsg(
        res.added > 0
          ? `今日のリストに${res.added}件追加しました${
              res.skipped > 0
                ? `（${res.skipped}件はもう入っていたので除きました）`
                : ""
            }`
          : "もうリストに入っています",
      );
      invalidate();
    },
    onError: (e) => setTaskMgrMsg(e.message),
  });
  // Updates the registered pool task's own text (title + deadline)
  // from the inline form in the pick list row.
  const updatePool = useMutation({
    mutationFn: async (args: {
      id: number;
      title: string;
      dueDate: string | null;
    }) =>
      await api.updatePoolTask({
        id: args.id,
        title: args.title,
        dueDate: args.dueDate,
        pin,
      }),
    onSuccess: (_res, args) => {
      setEditingPoolId(null);
      setTaskMgrMsg("更新しました");
      // A pending pick-edit seeded from the old text is dropped so
      // the pick inputs re-seed from the updated registered task.
      setPickEdits((prev) => {
        if (!(args.id in prev)) return prev;
        const next = { ...prev };
        delete next[args.id];
        return next;
      });
      invalidate();
    },
    onError: (e) => {
      setPoolEditError(e.message);
      setTaskMgrMsg(e.message);
    },
  });
  const [newChildName, setNewChildName] = useState("");
  const [renameDrafts, setRenameDrafts] = useState<Record<number, string>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [childMsg, setChildMsg] = useState<string | null>(null);

  const addChild = useMutation({
    mutationFn: async () =>
      await api.addChild({ name: newChildName.trim(), pin }),
    onSuccess: (res) => {
      setNewChildName("");
      setChildMsg("追加しました");
      invalidate();
      onSelectChild(res.id);
    },
    onError: (e) => setChildMsg(e.message),
  });
  const setChildColor = useMutation({
    mutationFn: async (args: { id: number; color: ChildThemeColor }) =>
      await api.setChildColor({ id: args.id, color: args.color, pin }),
    onSuccess: () => {
      setChildMsg("色を変更しました");
      invalidate();
    },
    onError: (e) => setChildMsg(e.message),
  });
  const setChildCharacter = useMutation({
    mutationFn: async (args: { id: number; character: ChildCharacter }) =>
      await api.setChildCharacter({
        id: args.id,
        character: args.character,
        pin,
      }),
    onSuccess: () => {
      setChildMsg("キャラを変更しました");
      invalidate();
    },
    onError: (e) => setChildMsg(e.message),
  });
  const renameChild = useMutation({
    mutationFn: async (args: { id: number; name: string }) =>
      await api.renameChild({ id: args.id, name: args.name, pin }),
    onSuccess: () => {
      setChildMsg("変更しました");
      invalidate();
    },
    onError: (e) => setChildMsg(e.message),
  });
  const deleteChild = useMutation({
    mutationFn: async (id: number) => await api.deleteChild({ id, pin }),
    onSuccess: (_res, id) => {
      setConfirmDeleteId(null);
      setChildMsg("削除しました");
      if (id === childId) {
        const rest = childList.filter((c) => c.id !== id);
        if (rest[0]) onSelectChild(rest[0].id);
      }
      invalidate();
    },
    onError: (e) => setChildMsg(e.message),
  });

  const wrapAction = (fn: (pin?: string) => void) => {
    setActionError(null);
    fn(pin);
  };

  // Pool tasks already on today's list cannot be picked again.
  const pickedTodayPoolIds = new Set(
    s.todayTasks
      .map((t) => t.pool_id)
      .filter((id): id is number => id != null),
  );
  const selectableCount = s.taskPool.filter(
    (p) => !pickedTodayPoolIds.has(p.id),
  ).length;
  const selectedCount = selectedPoolIds.filter(
    (id) => !pickedTodayPoolIds.has(id),
  ).length;
  const pendingPicks = s.todayTasks.filter(
    (t) => t.approval_status === "pending",
  );
  // Bulk approval checklist: pending picks are checked by default.
  const checkedPickIds = pendingPicks
    .filter((t) => pickChecks[t.id] ?? true)
    .map((t) => t.id);
  const pickedStatusByPoolId = new Map(
    s.todayTasks
      .filter((t) => t.pool_id != null)
      .map((t) => [t.pool_id as number, t.approval_status] as const),
  );
  if (!unlocked) {
    return (
      <section className="mt-5" aria-label="保護者エリア">
        <PinPad
          label="保護者のPIN"
          error={pinError}
          onDone={(entered) => {
            // Verify by attempting a no-op read path: store the PIN and
            // unlock; a wrong PIN surfaces on the next action.
            setPin(entered);
            setPinError(null);
            setUnlocked(true);
          }}
        />
        <div className="mt-3 flex justify-center">
          <HelpButton
            label="PIN入力の説明"
            onClick={() =>
              setHelp({
                title: "PIN入力",
                body: <p>PINが違うと操作できません。</p>,
              })
            }
          />
        </div>
        {help ? <HelpModal help={help} onClose={() => setHelp(null)} /> : null}
      </section>
    );
  }

  return (
    <div>
      {/* Pending approvals */}
      <section className="mt-5" aria-label="承認待ちの勉強記録">
        <h2 className="flex items-center gap-2 text-lg font-extrabold">
          <Mascot size={32} variant="happy" animate={false} />
          承認待ち（{childName}）
          <StarIcon size={18} />
        </h2>
        {actionError ? (
          <p className="mt-2 text-sm font-bold text-[var(--accent)]">
            {actionError}
          </p>
        ) : null}
        {pendingSessions.length === 0 ? (
          <p className="mt-2 text-sm text-[var(--dim)]">
            承認待ちなし
          </p>
        ) : (
          <ul className="mt-3 space-y-2">
            {pendingSessions.map((sess) => {
              const hasPhoto = sess.proof_photo_url != null;
              const checked = photoChecked[sess.id] ?? false;
              const sessTaskComment = sess.task_title
                ? taskComment({
                    title: sess.task_title,
                    subject: sess.subject,
                    unit_name: sess.unit_name,
                    range_from: sess.range_from,
                    range_to: sess.range_to,
                    round_number: sess.round_number,
                  })
                : null;
              return (
              <li
                key={sess.id}
                style={subjectTint(sess.subject)}
                className="rounded-xl bg-[var(--surface)] px-4 py-3"
              >
                <p className="font-bold">
                  {sess.subject}
                  {sessionUnitLabel(sess)
                    ? `・${sessionUnitLabel(sess)}`
                    : ""}{" "}
                  {sess.minutes}分
                  <span className="ml-2 text-sm font-bold text-[var(--dim)]">
                    {formatDay(sess.local_date)}
                  </span>
                </p>
                {sess.points > 0 ? (
                  <p className="mt-1 flex items-center gap-1 text-sm font-bold text-[var(--gold-text)]">
                    <StarIcon size={16} /> {sess.points}ポイント
                  </p>
                ) : null}
                {sessTaskComment ? (
                  <p className="mt-1 text-sm font-bold">
                    {sessTaskComment}
                  </p>
                ) : null}
                {sess.handwriting_comment ? (
                  <p className="mt-1 text-sm text-[var(--dim)]">
                    {sess.handwriting_comment}
                  </p>
                ) : null}
                {sess.from_task ? (
                  <label className="mt-2 flex min-h-[36px] cursor-pointer items-center gap-2 text-sm font-bold">
                    <input
                      type="checkbox"
                      aria-label={`${sess.subject} ${sess.minutes}分を承認して、明日も同じタスクを出す`}
                      checked={carryTomorrow[sess.id] ?? false}
                      onChange={() =>
                        setCarryTomorrow((prev) => ({
                          ...prev,
                          [sess.id]: !(prev[sess.id] ?? false),
                        }))
                      }
                      className="h-5 w-5 shrink-0 accent-[var(--pink-deep)]"
                    />
                    明日も出す
                  </label>
                ) : null}
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    aria-label={`${sess.subject} ${sess.minutes}分を承認`}
                    disabled={approvePending || (hasPhoto && !checked)}
                    onClick={() =>
                      wrapAction((p) =>
                        onApprove(
                          sess.id,
                          p,
                          carryTomorrow[sess.id] ?? false,
                        ),
                      )
                    }
                    className="min-h-[48px] rounded-full bg-[var(--mint)] font-extrabold text-[#07304a] disabled:opacity-50"
                  >
                    承認
                  </button>
                  <button
                    type="button"
                    aria-label={`${sess.subject} ${sess.minutes}分を却下`}
                    disabled={rejectPending}
                    onClick={() => wrapAction((p) => onReject(sess.id, p))}
                    className="min-h-[48px] rounded-full bg-[var(--surface-2)] font-extrabold text-[var(--dim)] disabled:opacity-50"
                  >
                    却下
                  </button>
                </div>
                {sess.day_bonus_points > 0 ? (
                  <p className="mt-1 text-sm font-bold text-[var(--dim)]">
                    {sess.day_type === "weekend" ? "土日・祝日" : "平日"}
                    ボーナス +{sess.day_bonus_points}込み
                  </p>
                ) : null}
                {sess.target_minutes != null ? (
                  <p className="mt-1 text-sm font-bold text-[var(--dim)]">
                    目標{sess.target_minutes}分 → {sess.minutes}分
                    {sess.minutes < sess.target_minutes
                      ? `（${sess.target_minutes - sess.minutes}分早い）`
                      : ""}
                    {sess.bonus_points > 0
                      ? ` ・ スピード +${sess.bonus_points}`
                      : ""}
                  </p>
                ) : null}
                {sess.quiz_score != null ? (
                  <p className="mt-1 text-sm font-bold text-[var(--dim)]">
                    小テスト {sess.quiz_score}点
                    {sess.quiz_bonus_points > 0
                      ? ` ・ ボーナス +${sess.quiz_bonus_points}`
                      : "（対象外）"}
                  </p>
                ) : null}
                {sess.hensachi != null ? (
                  <p className="mt-1 text-sm font-bold text-[var(--dim)]">
                    模試の偏差値 {sess.hensachi}
                    {sess.hensachi_bonus_points > 0
                      ? ` ・ ボーナス +${sess.hensachi_bonus_points}`
                      : "（対象外）"}
                  </p>
                ) : null}
                {sess.problems.length > 0 ? (
                  <ul className="mt-1 space-y-0.5 text-sm font-bold text-[var(--dim)]">
                    {sess.problems.map((p, i) => (
                      <li key={i}>
                        問題「{p.label}」：{p.attempts}回目で
                        {p.outcome === "done"
                          ? "解けた"
                          : p.outcome === "carry"
                            ? "完了（明日も出る）"
                            : "未完（明日も出る）"}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {sess.hensachi_report_url ? (
                  <div className="mt-2">
                    <p className="text-sm font-bold text-[var(--dim)]">
                      成績表PDF
                    </p>
                    <PdfViewer
                      src={sess.hensachi_report_url}
                      ariaLabel="模試の成績表PDF"
                      className="mt-1"
                      labels={{
                        loading: "読み込み中…",
                        loadError: "PDFを読み込めませんでした",
                        pageError: "ページを表示できませんでした",
                        previousPage: "前のページ",
                        nextPage: "次のページ",
                        pageIndicator: (p, t) => `${p} / ${t} ページ`,
                        navigationAriaLabel: "成績表のページ切り替え",
                        pageAriaLabel: (p) => `成績表 ${p}ページ目`,
                      }}
                    />
                  </div>
                ) : null}
                {sess.proof_photo_url ? (
                  <button
                    type="button"
                    aria-label={`${sess.subject} ${sess.minutes}分の写真を開いてポイントを確認`}
                    onClick={() => setViewingSession(sess)}
                    className={`mt-2 flex min-h-[44px] w-full items-center justify-center rounded-full px-4 text-sm font-extrabold ${
                      checked
                        ? "bg-[var(--surface-2)] text-[var(--dim)]"
                        : "bg-[var(--gold)] text-[#4a3200]"
                    }`}
                  >
                    {checked
                      ? "✓ 確認済み（もう一度開く）"
                      : "写真を開いてポイントを確認する"}
                  </button>
                ) : null}
              </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Task pool / today's picks / long tasks */}
      <section className="mt-8" aria-label="タスク管理">
        <h2 className="flex items-center gap-2 text-lg font-extrabold">
          <Mascot size={32} variant="star" animate={false} />
          タスク管理（{childName}）
          <StarIcon size={18} />
        </h2>
        {taskMgrMsg ? (
          <p className="mt-2 text-sm font-bold text-[var(--mint)]">
            {taskMgrMsg}
          </p>
        ) : null}
        {pendingPicks.length > 0 ? (
          <div className="mt-3 rounded-xl bg-[var(--surface)] p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-extrabold">
                子どもが選んだ確認待ち（{pendingPicks.length}件）
              </p>
                <HelpButton
                  label="子どもが選んだ確認待ちの説明"
                  onClick={() =>
                    setHelp({
                      title: "子どもが選んだ確認待ち",
                      body: (
                        <p>
                          チェックしたタスクだけ承認されます（最初は全部選ぶ済み）。
                        </p>
                      ),
                    })
                  }
                />
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={
                    checkedPickIds.length === 0 || approvePicks.isPending
                  }
                  onClick={() => {
                    setTaskMgrMsg(null);
                    approvePicks.mutate(checkedPickIds);
                  }}
                  className="min-h-[44px] flex-1 rounded-full bg-[var(--mint)] font-extrabold text-[#07304a] disabled:opacity-50"
                >
                  一括承認
                  {checkedPickIds.length > 0
                    ? `（${checkedPickIds.length}件）`
                    : ""}
                </button>
                <button
                  type="button"
                  disabled={approvePicks.isPending}
                  onClick={() =>
                    setPickChecks(
                      Object.fromEntries(
                        pendingPicks.map((t) => [t.id, true]),
                      ),
                    )
                  }
                  className="min-h-[44px] rounded-full bg-[var(--surface-2)] px-4 font-extrabold text-[var(--dim)] disabled:opacity-50"
                >
                  全部選ぶ
                </button>
                <button
                  type="button"
                  disabled={approvePicks.isPending}
                  onClick={() =>
                    setPickChecks(
                      Object.fromEntries(
                        pendingPicks.map((t) => [t.id, false]),
                      ),
                    )
                  }
                  className="min-h-[44px] rounded-full bg-[var(--surface-2)] px-4 font-extrabold text-[var(--dim)] disabled:opacity-50"
                >
                  全部はずす
                </button>
              </div>
              <ul className="mt-2 space-y-2">
                {pendingPicks.map((t) => {
                  const checked = pickChecks[t.id] ?? true;
                  return (
                    <li
                      key={t.id}
                      style={subjectTint(t.subject)}
                      className={`rounded-lg px-3 py-2 ${
                        checked
                          ? "bg-[var(--gold)]/30 outline-2 outline-[var(--gold)]"
                          : "bg-[var(--gold)]/20"
                      }`}
                    >
                      <span className="flex items-start justify-between gap-3">
                        <label className="flex min-h-[36px] flex-1 cursor-pointer items-center gap-2">
                          <input
                            type="checkbox"
                            aria-label={`${t.title}を承認する`}
                            checked={checked}
                            disabled={approvePicks.isPending}
                            onChange={() =>
                              setPickChecks((prev) => ({
                                ...prev,
                                [t.id]: !checked,
                              }))
                            }
                            className="h-5 w-5 shrink-0 accent-[var(--gold)]"
                          />
                          <span className="text-sm font-bold">
                            {taskHeadline(t)}
                            <span className="ml-2 font-bold text-[var(--dim)]">
                              {taskComment(t)
                                ? `${taskComment(t)} ・ `
                                : ""}
                              {t.minutes}分
                            </span>
                          </span>
                        </label>
                        <button
                          type="button"
                          aria-label={`${t.title}の選択を却下する`}
                          disabled={deleteDaily.isPending}
                          onClick={() => deleteDaily.mutate(t.id)}
                          className="min-h-[36px] shrink-0 rounded-full bg-[var(--surface)] px-3 text-sm font-extrabold text-[var(--dim)] disabled:opacity-50"
                        >
                          却下
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>
          </div>
        ) : null}

        <div className="mt-3 rounded-xl bg-[var(--surface)] p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-extrabold">タスクを登録する</p>
            <HelpButton
              label="タスク登録の説明"
              onClick={() => setPoolHelpOpen(true)}
            />
          </div>
          <div className="mt-2 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="登録タスクの教科"
                value={poolSubject}
                onChange={(e) => {
                  setPoolSubject(e.target.value);
                  setPoolUnit("");
                  setPoolRangeFrom(null);
                  setPoolRangeTo(null);
                  setPoolRound(1);
                }}
                className="min-h-[44px] rounded-lg bg-[var(--surface-2)] px-3 py-2 font-extrabold text-[var(--text)] outline-none"
              >
                {SUBJECTS.map((sub) => (
                  <option key={sub} value={sub}>
                    {sub}
                  </option>
                ))}
              </select>
              <label className="flex items-center gap-1">
                <span className="text-sm font-bold text-[var(--dim)]">
                  期限
                </span>
                <input
                  type="date"
                  aria-label="登録タスクの期限"
                  value={poolDue}
                  onChange={(e) => setPoolDue(e.target.value)}
                  className="min-h-[44px] rounded-lg bg-[var(--surface-2)] px-3 py-2 font-bold text-[var(--text)] outline-none"
                />
              </label>
            </div>
            <p className="text-sm text-[var(--dim)]">
              {poolAutoDue
                ? `空欄なら ${formatMonthDay(poolAutoDue)} が期限`
                : `空欄なら期限なし`}
            </p>
            {SUBJECT_UNITS[poolSubject] ? (
              <div>
                <div
                  className="flex flex-wrap gap-2"
                  role="group"
                  aria-label="登録タスクの区分"
                >
                  <button
                    type="button"
                    aria-pressed={poolUnit === ""}
                    onClick={() => setPoolUnit("")}
                    className={`min-h-[40px] rounded-full px-4 text-sm font-bold ${
                      poolUnit === ""
                        ? "bg-[var(--pink)] text-[#4a1030]"
                        : "bg-[var(--surface-2)] text-[var(--text)]"
                    }`}
                  >
                    区分なし
                  </button>
                  {SUBJECT_UNITS[poolSubject].map((u) => (
                    <button
                      key={u}
                      type="button"
                      aria-pressed={poolUnit === u}
                      onClick={() => {
                        setPoolUnit(u);
                        setPoolRangeFrom(null);
                        setPoolRangeTo(null);
                        setPoolRound(1);
                      }}
                      className={`min-h-[40px] rounded-full px-4 text-sm font-bold ${
                        poolUnit === u
                          ? "bg-[var(--pink)] text-[#4a1030]"
                          : "bg-[var(--surface-2)] text-[var(--text)]"
                      }`}
                    >
                      {u}
                    </button>
                  ))}
                </div>
                {poolUnit !== "" && unitKind(poolUnit) === "pages" ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <span className="text-sm font-extrabold">ページ</span>
                    <label className="flex min-h-[40px] items-center gap-1 rounded-full bg-[var(--surface-2)] px-4">
                      <input
                        {...FIELDS.addPoolTask.rangeFrom}
                        type="number"
                        inputMode="numeric"
                        aria-label="登録タスクの始めるページ"
                        value={poolRangeFrom ?? ""}
                        onChange={(e) =>
                          setPoolRangeFrom(
                            e.target.value === ""
                              ? null
                              : e.target.valueAsNumber,
                          )
                        }
                        className="w-16 bg-transparent text-base font-bold tabular-nums text-[var(--text)] outline-none"
                      />
                      <span className="text-sm font-bold text-[var(--dim)]">
                        ページから
                      </span>
                    </label>
                    <label className="flex min-h-[40px] items-center gap-1 rounded-full bg-[var(--surface-2)] px-4">
                      <input
                        {...FIELDS.addPoolTask.rangeTo}
                        type="number"
                        inputMode="numeric"
                        aria-label="登録タスクの終わるページ"
                        value={poolRangeTo ?? ""}
                        onChange={(e) =>
                          setPoolRangeTo(
                            e.target.value === ""
                              ? null
                              : e.target.valueAsNumber,
                          )
                        }
                        className="w-16 bg-transparent text-base font-bold tabular-nums text-[var(--text)] outline-none"
                      />
                      <span className="text-sm font-bold text-[var(--dim)]">
                        ページまで
                      </span>
                    </label>
                  </div>
                ) : null}
                {poolUnit !== "" && unitKind(poolUnit) === "range" ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <span className="text-sm font-extrabold">範囲</span>
                    <label className="flex min-h-[40px] items-center gap-1 rounded-full bg-[var(--surface-2)] px-4">
                      <input
                        {...FIELDS.addPoolTask.rangeFrom}
                        type="number"
                        inputMode="numeric"
                        aria-label="登録タスクの範囲の始まり"
                        value={poolRangeFrom ?? ""}
                        onChange={(e) =>
                          setPoolRangeFrom(
                            e.target.value === ""
                              ? null
                              : e.target.valueAsNumber,
                          )
                        }
                        className="w-16 bg-transparent text-base font-bold tabular-nums text-[var(--text)] outline-none"
                      />
                    </label>
                    <span className="font-extrabold text-[var(--dim)]">〜</span>
                    <label className="flex min-h-[40px] items-center gap-1 rounded-full bg-[var(--surface-2)] px-4">
                      <input
                        {...FIELDS.addPoolTask.rangeTo}
                        type="number"
                        inputMode="numeric"
                        aria-label="登録タスクの範囲の終わり"
                        value={poolRangeTo ?? ""}
                        onChange={(e) =>
                          setPoolRangeTo(
                            e.target.value === ""
                              ? null
                              : e.target.valueAsNumber,
                          )
                        }
                        className="w-16 bg-transparent text-base font-bold tabular-nums text-[var(--text)] outline-none"
                      />
                    </label>
                  </div>
                ) : null}
                {poolUnit !== "" && unitKind(poolUnit) === "round" ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <span className="text-sm font-extrabold">第</span>
                    <input
                      {...FIELDS.addPoolTask.round}
                      type="number"
                      inputMode="numeric"
                      aria-label="登録タスクは第何回か"
                      value={Number.isFinite(poolRound) ? poolRound : ""}
                      onChange={(e) => setPoolRound(e.target.valueAsNumber)}
                      className="w-16 rounded-full bg-[var(--surface-2)] px-3 py-2 text-center text-base font-bold tabular-nums text-[var(--text)] outline-none"
                    />
                    <span className="text-sm font-extrabold">回</span>
                  </div>
                ) : null}
              </div>
            ) : null}
            <input
              {...FIELDS.addPoolTask.title}
              type="text"
              aria-label="登録タスクの名前"
              placeholder="名前（空欄でもOK）"
              value={poolTitle}
              onChange={(e) => setPoolTitle(e.target.value)}
              className="min-h-[44px] w-full rounded-lg bg-[var(--surface-2)] px-3 py-2 font-bold text-[var(--text)] outline-none"
            />
            <button
              type="button"
              disabled={addPool.isPending}
              onClick={() => {
                setTaskMgrMsg(null);
                addPool.mutate();
              }}
              className="min-h-[44px] w-full rounded-full bg-[var(--gold)] font-extrabold text-[#4a3200] disabled:opacity-50"
            >
              登録
            </button>
          </div>
        </div>

        {poolHelpOpen ? (
          <HelpModal
            help={{
              title: "タスクを登録する",
              body: (
                <>
                  <p>
                    よくあるタスクを登録しておくと、毎朝選ぶだけです。区分・ページ・期限も付けられます。名前は空欄でもOK。時間は今日のリストに入れてから入れます。
                  </p>
                </>
              ),
            }}
            onClose={() => setPoolHelpOpen(false)}
          />
        ) : null}

        <div className="mt-3 rounded-xl bg-[var(--surface)] p-4">
          {s.taskPool.length > 0 ? (
            <>
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-extrabold">
                  今日の分を選ぶ
                </p>
                <HelpButton
                  label="今日の分を選ぶの説明"
                  onClick={() =>
                    setHelp({
                      title: "今日の分を選ぶ",
                      body: (
                        <>
                          <p>
                            チェックして下のボタンで今日のリストに追加。期限とコメントは今日の分だけ変えられます（登録タスクは変わりません）。期限を空欄にすると期限なし。
                          </p>
                          <p>
                            登録タスク自体は「更新」ボタンで更新できます（次に選ぶときから反映。今日のリストの分はそのまま）。
                          </p>
                        </>
                      ),
                    })
                  }
                />
              </div>
              <ul className="mt-2 space-y-2">
                {s.taskPool.map((p) => {
                  const picked = pickedTodayPoolIds.has(p.id);
                  const checked = selectedPoolIds.includes(p.id);
                  return (
                    <li
                      key={p.id}
                      style={
                        checked && !picked
                          ? undefined
                          : subjectTint(p.subject, "var(--surface-2)")
                      }
                      className={`rounded-lg px-3 py-2 ${
                        checked && !picked
                          ? "bg-[var(--gold)]/30 outline-2 outline-[var(--gold)]"
                          : "bg-[var(--surface-2)]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-3">
                      <label
                        className={`flex min-h-[36px] flex-1 items-center gap-2 ${
                          picked ? "" : "cursor-pointer"
                        }`}
                      >
                        <input
                          type="checkbox"
                          aria-label={`${p.title}を今日の分に選ぶ`}
                          checked={picked || checked}
                          disabled={picked || pickSelected.isPending}
                          onChange={() => togglePoolSelection(p)}
                          className="h-5 w-5 shrink-0 accent-[var(--gold)]"
                        />
                        <span className="text-sm font-bold">
                          {taskHeadline(p)}
                          {taskComment(p) || p.due_date ? (
                            <span className="ml-2 font-bold text-[var(--dim)]">
                              {taskComment(p) ?? ""}
                              {p.due_date
                                ? `${taskComment(p) ? " ・ " : ""}期限 ${formatMonthDayOnly(p.due_date)}`
                                : ""}
                            </span>
                          ) : null}
                          {picked ? (
                            <span className="ml-2 rounded-full bg-[var(--mint)] px-2 py-0.5 text-xs font-extrabold text-[#07304a]">
                              {pickedStatusByPoolId.get(p.id) === "pending"
                                ? "確認待ち"
                                : "リスト入り"}
                            </span>
                          ) : null}
                        </span>
                      </label>
                      {editingPoolId !== p.id ? (
                      <div className="flex shrink-0 gap-1.5">
                        <button
                          type="button"
                          aria-label={`${p.title}の登録を更新`}
                          onClick={() => {
                            setPoolEditError(null);
                            setEditPoolTitle(p.title);
                            setEditPoolDue(p.due_date ?? "");
                            setEditingPoolId(p.id);
                          }}
                          className="min-h-[36px] rounded-full bg-[var(--surface)] px-3 text-sm font-extrabold text-[var(--pink-deep)]"
                        >
                          更新
                        </button>
                        <button
                          type="button"
                          aria-label={`${p.title}の登録を削除`}
                          disabled={deletePool.isPending}
                          onClick={() => deletePool.mutate(p.id)}
                          className="min-h-[36px] rounded-full bg-[var(--surface)] px-3 text-sm font-extrabold text-[var(--dim)] disabled:opacity-50"
                        >
                          削除
                        </button>
                      </div>
                      ) : null}
                      </div>
                      {editingPoolId === p.id ? (
                        <div className="mt-2">
                          <label className="flex items-center gap-1.5">
                            <span className="shrink-0 text-xs font-extrabold text-[var(--dim)]">
                              名前
                            </span>
                            <input
                              {...FIELDS.updatePoolTask.title}
                              type="text"
                              aria-label={`${p.title}の登録タスクの名前`}
                              value={editPoolTitle}
                              onChange={(e) => setEditPoolTitle(e.target.value)}
                              className="min-h-[40px] w-full rounded-lg bg-[var(--surface)] px-3 py-1.5 text-sm font-bold text-[var(--text)] outline-none"
                            />
                          </label>
                          <label className="mt-2 flex items-center gap-1.5">
                            <span className="shrink-0 text-xs font-extrabold text-[var(--dim)]">
                              期限
                            </span>
                            <input
                              type="date"
                              aria-label={`${p.title}の登録タスクの期限`}
                              value={editPoolDue}
                              onChange={(e) => setEditPoolDue(e.target.value)}
                              className="min-h-[40px] rounded-lg bg-[var(--surface)] px-3 py-1.5 text-sm font-bold text-[var(--text)] outline-none"
                            />
                            <span className="shrink-0 text-xs text-[var(--dim)]">
                              空欄で期限なし
                            </span>
                          </label>
                          {poolEditError ? (
                            <p className="mt-1 text-sm font-bold text-[var(--accent)]">
                              {poolEditError}
                            </p>
                          ) : null}
                          <div className="mt-2 flex gap-2">
                            <button
                              type="button"
                              aria-label={`${p.title}の登録を更新する`}
                              disabled={updatePool.isPending}
                              onClick={() => {
                                setPoolEditError(null);
                                setTaskMgrMsg(null);
                                updatePool.mutate({
                                  id: p.id,
                                  title: editPoolTitle.trim(),
                                  dueDate:
                                    editPoolDue === "" ? null : editPoolDue,
                                });
                              }}
                              className="min-h-[44px] flex-1 rounded-full bg-[var(--gold)] font-extrabold text-[#4a3200] disabled:opacity-50"
                            >
                              更新する
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingPoolId(null)}
                              className="min-h-[44px] rounded-full bg-[var(--surface)] px-4 font-extrabold text-[var(--dim)]"
                            >
                              キャンセル
                            </button>
                          </div>
                        </div>
                      ) : null}
                      {checked && !picked && editingPoolId !== p.id ? (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <label className="flex min-w-[180px] flex-1 items-center gap-1.5">
                            <span className="shrink-0 text-xs font-extrabold text-[var(--dim)]">
                              コメント
                            </span>
                            <input
                              {...FIELDS.pickTasksForToday.edits.title}
                              type="text"
                              aria-label={`${p.title}の今日の分のコメント（名前）`}
                              value={pickEdits[p.id]?.title ?? p.title}
                              onChange={(e) =>
                                setPickEdits((prev) => ({
                                  ...prev,
                                  [p.id]: {
                                    title: e.target.value,
                                    dueDate:
                                      prev[p.id]?.dueDate ?? p.due_date ?? "",
                                  },
                                }))
                              }
                              className="min-h-[40px] w-full rounded-lg bg-[var(--surface)] px-3 py-1.5 text-sm font-bold text-[var(--text)] outline-none"
                            />
                          </label>
                          <label className="flex items-center gap-1.5">
                            <span className="shrink-0 text-xs font-extrabold text-[var(--dim)]">
                              期限
                            </span>
                            <input
                              type="date"
                              aria-label={`${p.title}の今日の分の期限`}
                              value={pickEdits[p.id]?.dueDate ?? p.due_date ?? ""}
                              onChange={(e) =>
                                setPickEdits((prev) => ({
                                  ...prev,
                                  [p.id]: {
                                    title: prev[p.id]?.title ?? p.title,
                                    dueDate: e.target.value,
                                  },
                                }))
                              }
                              className="min-h-[40px] rounded-lg bg-[var(--surface)] px-3 py-1.5 text-sm font-bold text-[var(--text)] outline-none"
                            />
                          </label>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={selectedCount === 0 || pickSelected.isPending}
                  onClick={() => {
                    setTaskMgrMsg(null);
                    pickSelected.mutate();
                  }}
                  className="min-h-[44px] flex-1 rounded-full bg-[var(--mint)] font-extrabold text-[#07304a] disabled:opacity-50"
                >
                  今日のリストに追加
                  {selectedCount > 0 ? `（${selectedCount}件）` : ""}
                </button>
                <button
                  type="button"
                  disabled={selectableCount === 0 || pickSelected.isPending}
                  onClick={() =>
                    setSelectedPoolIds(
                      s.taskPool
                        .filter((p) => !pickedTodayPoolIds.has(p.id))
                        .map((p) => p.id),
                    )
                  }
                  className="min-h-[44px] rounded-full bg-[var(--surface-2)] px-4 font-extrabold text-[var(--dim)] disabled:opacity-50"
                >
                  全部選ぶ
                </button>
                <button
                  type="button"
                  disabled={selectedPoolIds.length === 0 || pickSelected.isPending}
                  onClick={() => setSelectedPoolIds([])}
                  className="min-h-[44px] rounded-full bg-[var(--surface-2)] px-4 font-extrabold text-[var(--dim)] disabled:opacity-50"
                >
                  選択をクリア
                </button>
              </div>
            </>
          ) : (
            <p className="mt-2 text-sm text-[var(--dim)]">
              まだ登録がありません。
            </p>
          )}
        </div>
      </section>

      {/* Rates */}
      <section className="mt-8" aria-label="交換レート設定">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-lg font-extrabold">
            <Mascot size={32} animate={false} />
            交換レート・ボーナス設定（{childName}）
            <StarIcon size={18} />
          </h2>
          <HelpButton
            label="交換レート・ボーナス設定の説明"
            onClick={() =>
              setHelp({
                title: "交換レート・ボーナス設定",
                body: (
                  <p>
                    レートは子どもごとです。別の子は上のボタンで切り替えて変更してください。タスクのポイントはコンプリートボーナスで付き、時間で付くのは自習室だけです。
                  </p>
                ),
              })
            }
          />
        </div>
        <form
          className="mt-3 space-y-4 rounded-xl bg-[var(--surface)] p-4"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            const badPercent = [weekdayPercent, weekendPercent].some(
              (p) => !Number.isFinite(p) || p < 0 || p > 300,
            );
            if (badPercent) {
              setSettingsMsg(
                "平日／休日ボーナスは0〜300%で入れてください",
              );
              return;
            }
            const badCompletionBonus = [subjectBonus, allDayBonus].some(
              (p) => !Number.isFinite(p) || p < 0 || p > 1000,
            );
            if (badCompletionBonus) {
              setSettingsMsg(
                "コンプリートボーナスは0〜1000ポイントで入れてください",
              );
              return;
            }
            const badSurcharge =
              !Number.isFinite(surchargePercent) ||
              surchargePercent < 0 ||
              surchargePercent > 300 ||
              (morningSurchargePercent != null &&
                (!Number.isFinite(morningSurchargePercent) ||
                  morningSurchargePercent < 0 ||
                  morningSurchargePercent > 300)) ||
              !Number.isFinite(morningStart) ||
              !Number.isFinite(morningEnd) ||
              morningStart >= morningEnd;
            if (badSurcharge) {
              setSettingsMsg(
                "割増率は0〜300%、朝の時間帯は開始＜終了で入れてください",
              );
              return;
            }
            const badRule = quizRules.some(
              (r) =>
                !r.subject.trim() ||
                !Number.isFinite(r.minScore) ||
                r.minScore < 0 ||
                r.minScore > 100 ||
                !Number.isFinite(r.bonusPoints) ||
                r.bonusPoints < 1,
            );
            if (badRule) {
              setSettingsMsg(
                "小テストボーナスの数字を確認してください",
              );
              return;
            }
            const badHensachiRule = hensachiRules.some(
              (r) =>
                !r.subject.trim() ||
                !Number.isFinite(r.minDeviation) ||
                r.minDeviation < 0 ||
                r.minDeviation > 100 ||
                !Number.isFinite(r.bonusPoints) ||
                r.bonusPoints < 1,
            );
            if (badHensachiRule) {
              setSettingsMsg(
                "偏差値ボーナスの数字を確認してください",
              );
              return;
            }
            setSettingsMsg(null);
            updateSettings.mutate();
          }}
        >
          <label className="block">
            <span className="text-sm font-bold text-[var(--dim)]">
              何分で1ポイント？
            </span>
            <span className="mt-1 flex items-center gap-2">
              <input
                {...FIELDS.updateSettings.studyMinutesPerPoint}
                type="number"
                inputMode="numeric"
                aria-label="1ポイントに必要な勉強時間（分）"
                value={studyRate}
                onChange={(e) => setStudyRate(e.target.valueAsNumber)}
                className="w-24 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
              />
              <span className="font-bold">分で1ポイント</span>
            </span>
          </label>
          <label className="block">
            <span className="text-sm font-bold text-[var(--dim)]">
              ゲーム1分＝何ポイント？
            </span>
            <span className="mt-1 flex items-center gap-2">
              <input
                {...FIELDS.updateSettings.pointsPerGameMinute}
                type="number"
                inputMode="numeric"
                aria-label="ゲーム1分に必要なポイント"
                value={gameRate}
                onChange={(e) => setGameRate(e.target.valueAsNumber)}
                className="w-24 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
              />
              <span className="font-bold">ポイントで1分</span>
            </span>
          </label>
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-bold text-[var(--dim)]">
                平日／土日・祝日ボーナス
              </span>
              <HelpButton
                label="平日／土日・祝日ボーナスの説明"
                onClick={() =>
                  setHelp({
                    title: "平日／土日・祝日ボーナス",
                    body: (
                      <p>
                        自習室の基本ポイントへの加算率を、平日と土日・祝日で別々に設定できます（祝日は日本の祝日で判定）。0%でなし。時刻を入れると、その時刻までに記録した分だけ対象です（記録した時刻で判定）。空欄で時刻条件なし。
                      </p>
                    ),
                  })
                }
              />
            </div>
            <div className="mt-2 space-y-3">
              <div>
                <label className="flex items-center gap-2">
                  <span className="w-20 text-sm font-bold">平日</span>
                  <span className="font-bold">+</span>
                  <input
                    {...FIELDS.updateSettings.weekdayBonusPercent}
                    type="number"
                    inputMode="numeric"
                    aria-label="平日ボーナス（%）"
                    value={Number.isFinite(weekdayPercent) ? weekdayPercent : ""}
                    onChange={(e) => setWeekdayPercent(e.target.valueAsNumber)}
                    className="w-24 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
                  />
                  <span className="font-bold">%</span>
                </label>
                <span className="mt-1 flex flex-wrap items-center gap-2 pl-20">
                  <input
                    {...FIELDS.updateSettings.weekdayBonusDeadline}
                    type="time"
                    aria-label="平日ボーナスの時刻（この時刻までに完了）"
                    value={weekdayDeadline}
                    onChange={(e) => setWeekdayDeadline(e.target.value)}
                    className="rounded-lg bg-[var(--surface-2)] px-3 py-2 font-extrabold tabular-nums text-[var(--text)] outline-none"
                  />
                  <span className="text-sm font-bold text-[var(--dim)]">
                    までに完了
                  </span>
                  {weekdayDeadline ? (
                    <button
                      type="button"
                      aria-label="平日ボーナスの時刻の条件をなしにする"
                      onClick={() => setWeekdayDeadline("")}
                      className="min-h-[36px] rounded-full bg-[var(--surface-2)] px-3 text-sm font-extrabold text-[var(--dim)]"
                    >
                      時刻なし
                    </button>
                  ) : null}
                </span>
              </div>
              <div>
                <label className="flex items-center gap-2">
                  <span className="w-20 text-sm font-bold">土日・祝日</span>
                  <span className="font-bold">+</span>
                  <input
                    {...FIELDS.updateSettings.weekendBonusPercent}
                    type="number"
                    inputMode="numeric"
                    aria-label="土日・祝日ボーナス（%）"
                    value={Number.isFinite(weekendPercent) ? weekendPercent : ""}
                    onChange={(e) => setWeekendPercent(e.target.valueAsNumber)}
                    className="w-24 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
                  />
                  <span className="font-bold">%</span>
                </label>
                <span className="mt-1 flex flex-wrap items-center gap-2 pl-20">
                  <input
                    {...FIELDS.updateSettings.weekendBonusDeadline}
                    type="time"
                    aria-label="土日・祝日ボーナスの時刻（この時刻までに完了）"
                    value={weekendDeadline}
                    onChange={(e) => setWeekendDeadline(e.target.value)}
                    className="rounded-lg bg-[var(--surface-2)] px-3 py-2 font-extrabold tabular-nums text-[var(--text)] outline-none"
                  />
                  <span className="text-sm font-bold text-[var(--dim)]">
                    までに完了
                  </span>
                  {weekendDeadline ? (
                    <button
                      type="button"
                      aria-label="土日・祝日ボーナスの時刻の条件をなしにする"
                      onClick={() => setWeekendDeadline("")}
                      className="min-h-[36px] rounded-full bg-[var(--surface-2)] px-3 text-sm font-extrabold text-[var(--dim)]"
                    >
                      時刻なし
                    </button>
                  ) : null}
                </span>
              </div>
            </div>
          </div>
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-bold text-[var(--dim)]">
                コンプリートボーナス
              </span>
              <HelpButton
                label="コンプリートボーナスの説明"
                onClick={() =>
                  setHelp({
                    title: "コンプリートボーナス",
                    body: (
                      <p>
                        教科のタスクが全部終わって承認されると、その教科にポイントが付きます。1日分が全部終わると翌日にポイントが付きます。0でなし。あわせて、その教科の字の平均点÷10（四捨五入）も付きます（写真で採点された記録がある教科だけ）。
                      </p>
                    ),
                  })
                }
              />
            </div>
            <div className="mt-2 space-y-2">
              <label className="flex items-center gap-2">
                <span className="w-28 text-sm font-bold">教科ごと</span>
                <span className="font-bold">+</span>
                <input
                  {...FIELDS.updateSettings.subjectCompleteBonusPoints}
                  type="number"
                  inputMode="numeric"
                  aria-label="教科コンプリートボーナス（ポイント）"
                  value={Number.isFinite(subjectBonus) ? subjectBonus : ""}
                  onChange={(e) => setSubjectBonus(e.target.valueAsNumber)}
                  className="w-24 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
                />
                <span className="font-bold">ポイント</span>
              </label>
              <label className="flex items-center gap-2">
                <span className="w-28 text-sm font-bold">全教科（翌日）</span>
                <span className="font-bold">+</span>
                <input
                  {...FIELDS.updateSettings.allCompleteBonusPoints}
                  type="number"
                  inputMode="numeric"
                  aria-label="全教科コンプリート翌日ボーナス（ポイント）"
                  value={Number.isFinite(allDayBonus) ? allDayBonus : ""}
                  onChange={(e) => setAllDayBonus(e.target.valueAsNumber)}
                  className="w-24 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
                />
                <span className="font-bold">ポイント</span>
              </label>
            </div>
          </div>
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-bold text-[var(--dim)]">
                塾の曜日
              </span>
              <HelpButton
                label="塾の曜日の説明"
                onClick={() =>
                  setHelp({
                    title: "塾の曜日",
                    body: (
                      <p>
                        タスク登録で期限を空欄にすると、その教科の次の塾の日（当日除く）が自動で期限になります。未選択の教科は期限なしです。
                      </p>
                    ),
                  })
                }
              />
            </div>
            <div className="mt-2 space-y-2">
              {SUBJECTS.map((sub) => {
                const days = jukuSchedule[sub] ?? [];
                return (
                  <div key={sub} className="flex flex-wrap items-center gap-1">
                    <span className="w-12 shrink-0 text-sm font-bold">{sub}</span>
                    {WEEKDAY_LABELS.map((label, dow) => {
                      const on = days.includes(dow);
                      return (
                        <button
                          key={dow}
                          type="button"
                          aria-pressed={on}
                          aria-label={`${sub}の塾の曜日：${label}曜日`}
                          onClick={() =>
                            setJukuSchedule((prev) => ({
                              ...prev,
                              [sub]: on
                                ? (prev[sub] ?? []).filter((d) => d !== dow)
                                : [...(prev[sub] ?? []), dow].sort(
                                    (a, b) => a - b,
                                  ),
                            }))
                          }
                          className={`min-h-[36px] w-8 rounded-full text-sm font-extrabold ${
                            on
                              ? "bg-[var(--pink-deep)] text-white"
                              : "bg-[var(--surface-2)] text-[var(--dim)]"
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-bold text-[var(--dim)]">
                プレイ延長の割増率
              </span>
              <HelpButton
                label="プレイ延長の割増率の説明"
                onClick={() =>
                  setHelp({
                    title: "プレイ延長の割増率",
                    body: (
                      <p>
                        自動延長と5分以上の追加にかかる割増です（開始時に固定）。平日朝は別枠にできます（空欄なら通常と同じ）。
                      </p>
                    ),
                  })
                }
              />
            </div>
            <div className="mt-2 space-y-2">
              <label className="flex items-center gap-2">
                <span className="w-28 text-sm font-bold">通常</span>
                <span className="font-bold">+</span>
                <input
                  {...FIELDS.updateSettings.extensionSurchargePercent}
                  type="number"
                  inputMode="numeric"
                  aria-label="通常の延長の割増率（%）"
                  value={
                    Number.isFinite(surchargePercent) ? surchargePercent : ""
                  }
                  onChange={(e) =>
                    setSurchargePercent(e.target.valueAsNumber)
                  }
                  className="w-24 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
                />
                <span className="font-bold">%</span>
              </label>
              <label className="flex items-center gap-2">
                <span className="w-28 text-sm font-bold">平日朝</span>
                <span className="font-bold">+</span>
                <input
                  {...FIELDS.updateSettings
                    .weekdayMorningExtensionSurchargePercent}
                  type="number"
                  inputMode="numeric"
                  aria-label="平日朝の延長の割増率（%）"
                  value={morningSurchargePercent ?? ""}
                  onChange={(e) =>
                    setMorningSurchargePercent(
                      e.target.value === "" ? null : e.target.valueAsNumber,
                    )
                  }
                  className="w-24 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
                />
                <span className="font-bold">%</span>
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <span className="w-28 text-sm font-bold">朝の時間帯</span>
                <input
                  {...FIELDS.updateSettings.morningStartHour}
                  type="number"
                  inputMode="numeric"
                  aria-label="平日朝の開始時刻（時）"
                  value={Number.isFinite(morningStart) ? morningStart : ""}
                  onChange={(e) => setMorningStart(e.target.valueAsNumber)}
                  className="w-20 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
                />
                <span className="font-bold">時から</span>
                <input
                  {...FIELDS.updateSettings.morningEndHour}
                  type="number"
                  inputMode="numeric"
                  aria-label="平日朝の終了時刻（時）"
                  value={Number.isFinite(morningEnd) ? morningEnd : ""}
                  onChange={(e) => setMorningEnd(e.target.valueAsNumber)}
                  className="w-20 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
                />
                <span className="font-bold">時まで</span>
              </div>
            </div>
          </div>
          <div className="flex items-start justify-between gap-2">
          <label className="block">
            <span className="text-sm font-bold text-[var(--dim)]">
              「ていねい」の基準
            </span>
            <span className="mt-1 flex items-center gap-2">
              <input
                {...FIELDS.updateSettings.neatThreshold}
                type="number"
                inputMode="numeric"
                aria-label="字のスコアの「ていねい」基準（点）"
                value={neatThreshold}
                onChange={(e) => setNeatThreshold(e.target.valueAsNumber)}
                className="w-24 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
              />
              <span className="font-bold">点以上</span>
            </span>
          </label>
          <HelpButton
            label="字のスコアの説明"
            onClick={() =>
              setHelp({
                title: "字のスコア",
                body: (
                  <p>
                    字の採点はアプリが写真から自動で行います。基準は表示の目安です。承認は内容を見て判断してください。
                  </p>
                ),
              })
            }
          />
          </div>
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-bold text-[var(--dim)]">
                小テストボーナス
              </span>
              <HelpButton
                label="小テストボーナスの説明"
                onClick={() =>
                  setHelp({
                    title: "小テストボーナス",
                    body: (
                      <p>
                        何点以上で何ポイント追加か、教科ごとに設定できます。複数行ある場合は一番高い基準のボーナスが付きます。どのルールにも合わない点数は、点数÷10（四捨五入）ポイントです。
                      </p>
                    ),
                  })
                }
              />
            </div>
            {quizRules.length === 0 ? (
              <p className="mt-2 text-sm font-bold text-[var(--dim)]">
                ボーナスなし
              </p>
            ) : null}
            <ul className="mt-2 space-y-2">
              {quizRules.map((rule, i) => (
                <li key={i} className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label={`小テストボーナス${i + 1}：教科`}
                    value={rule.subject}
                    onChange={(e) =>
                      setQuizRules((prev) =>
                        prev.map((r, j) =>
                          j === i ? { ...r, subject: e.target.value } : r,
                        ),
                      )
                    }
                    className="min-h-[44px] rounded-lg bg-[var(--surface-2)] px-3 py-2 font-extrabold text-[var(--text)] outline-none"
                  >
                    {SUBJECTS.map((sub) => (
                      <option key={sub} value={sub}>
                        {sub}
                      </option>
                    ))}
                  </select>
                  <input
                    {...FIELDS.updateSettings.quizBonusRules.minScore}
                    type="number"
                    inputMode="numeric"
                    aria-label={`小テストボーナス${i + 1}：何点以上か`}
                    value={Number.isFinite(rule.minScore) ? rule.minScore : ""}
                    onChange={(e) =>
                      setQuizRules((prev) =>
                        prev.map((r, j) =>
                          j === i
                            ? { ...r, minScore: e.target.valueAsNumber }
                            : r,
                        ),
                      )
                    }
                    className="w-20 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
                  />
                  <span className="text-sm font-bold">点以上で</span>
                  <input
                    {...FIELDS.updateSettings.quizBonusRules.bonusPoints}
                    type="number"
                    inputMode="numeric"
                    aria-label={`小テストボーナス${i + 1}：何ポイント追加か`}
                    value={
                      Number.isFinite(rule.bonusPoints) ? rule.bonusPoints : ""
                    }
                    onChange={(e) =>
                      setQuizRules((prev) =>
                        prev.map((r, j) =>
                          j === i
                            ? { ...r, bonusPoints: e.target.valueAsNumber }
                            : r,
                        ),
                      )
                    }
                    className="w-20 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
                  />
                  <span className="text-sm font-bold">ポイント追加</span>
                  <button
                    type="button"
                    aria-label={`小テストボーナス${i + 1}を削除`}
                    onClick={() =>
                      setQuizRules((prev) => prev.filter((_, j) => j !== i))
                    }
                    className="min-h-[40px] rounded-full bg-[var(--surface-2)] px-3 text-sm font-extrabold text-[var(--dim)]"
                  >
                    削除
                  </button>
                </li>
              ))}
            </ul>
            {quizRules.length < 20 ? (
              <button
                type="button"
                onClick={() =>
                  setQuizRules((prev) => [
                    ...prev,
                    { subject: "国語", minScore: 80, bonusPoints: 2 },
                  ])
                }
                className="mt-2 min-h-[44px] rounded-full bg-[var(--surface-2)] px-4 font-extrabold text-[var(--pink-deep)]"
              >
                ＋ 追加
              </button>
            ) : null}
          </div>
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-bold text-[var(--dim)]">
                偏差値ボーナス
              </span>
              <HelpButton
                label="模試の偏差値ボーナスの説明"
                onClick={() =>
                  setHelp({
                    title: "模試の偏差値ボーナス",
                    body: (
                      <p>
                        偏差値いくつ以上で何ポイント追加か、教科ごとに設定できます。複数行ある場合は一番高い基準のボーナスが付きます。合わない偏差値はポイントなし（記録は残ります）。
                      </p>
                    ),
                  })
                }
              />
            </div>
            {hensachiRules.length === 0 ? (
              <p className="mt-2 text-sm font-bold text-[var(--dim)]">
                ボーナスなし
              </p>
            ) : null}
            <ul className="mt-2 space-y-2">
              {hensachiRules.map((rule, i) => (
                <li key={i} className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label={`偏差値ボーナス${i + 1}：教科`}
                    value={rule.subject}
                    onChange={(e) =>
                      setHensachiRules((prev) =>
                        prev.map((r, j) =>
                          j === i ? { ...r, subject: e.target.value } : r,
                        ),
                      )
                    }
                    className="min-h-[44px] rounded-lg bg-[var(--surface-2)] px-3 py-2 font-extrabold text-[var(--text)] outline-none"
                  >
                    {SUBJECTS.map((sub) => (
                      <option key={sub} value={sub}>
                        {sub}
                      </option>
                    ))}
                  </select>
                  <span className="text-sm font-bold">偏差値</span>
                  <input
                    {...FIELDS.updateSettings.hensachiBonusRules.minDeviation}
                    type="number"
                    inputMode="decimal"
                    step={0.1}
                    aria-label={`偏差値ボーナス${i + 1}：偏差値いくつ以上か`}
                    value={
                      Number.isFinite(rule.minDeviation) ? rule.minDeviation : ""
                    }
                    onChange={(e) =>
                      setHensachiRules((prev) =>
                        prev.map((r, j) =>
                          j === i
                            ? { ...r, minDeviation: e.target.valueAsNumber }
                            : r,
                        ),
                      )
                    }
                    className="w-24 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
                  />
                  <span className="text-sm font-bold">以上で</span>
                  <input
                    {...FIELDS.updateSettings.hensachiBonusRules.bonusPoints}
                    type="number"
                    inputMode="numeric"
                    aria-label={`偏差値ボーナス${i + 1}：何ポイント追加か`}
                    value={
                      Number.isFinite(rule.bonusPoints) ? rule.bonusPoints : ""
                    }
                    onChange={(e) =>
                      setHensachiRules((prev) =>
                        prev.map((r, j) =>
                          j === i
                            ? { ...r, bonusPoints: e.target.valueAsNumber }
                            : r,
                        ),
                      )
                    }
                    className="w-20 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums text-[var(--text)] outline-none"
                  />
                  <span className="text-sm font-bold">ポイント追加</span>
                  <button
                    type="button"
                    aria-label={`偏差値ボーナス${i + 1}を削除`}
                    onClick={() =>
                      setHensachiRules((prev) =>
                        prev.filter((_, j) => j !== i),
                      )
                    }
                    className="min-h-[40px] rounded-full bg-[var(--surface-2)] px-3 text-sm font-extrabold text-[var(--dim)]"
                  >
                    削除
                  </button>
                </li>
              ))}
            </ul>
            {hensachiRules.length < 20 ? (
              <button
                type="button"
                onClick={() =>
                  setHensachiRules((prev) => [
                    ...prev,
                    { subject: "国語", minDeviation: 55, bonusPoints: 5 },
                  ])
                }
                className="mt-2 min-h-[44px] rounded-full bg-[var(--surface-2)] px-4 font-extrabold text-[var(--pink-deep)]"
              >
                ＋ 追加
              </button>
            ) : null}
          </div>
          {settingsMsg ? (
            <p className="text-sm font-bold text-[var(--mint)]">
              {settingsMsg}
            </p>
          ) : null}
          <button
            type="submit"
            disabled={updateSettings.isPending}
            className="min-h-[48px] w-full rounded-full bg-[var(--gold)] font-extrabold text-[#4a3200] disabled:opacity-50"
          >
            保存
          </button>
        </form>
      </section>

      {/* Children management */}
      <section className="mt-8" aria-label="子どもの管理">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-lg font-extrabold">
            <Mascot size={32} animate={false} />
            子どもの管理
            <StarIcon size={18} />
          </h2>
          <HelpButton
            label="子どもの管理の説明"
            onClick={() =>
              setHelp({
                title: "子どもの管理",
                body: (
                  <p>
                    ポイント・タスク・設定は子どもごと。PINは家族共通です。色ボタンで背景の色、キャラボタンでマスコットが変わります（ノアの間は専用の色になります）。
                  </p>
                ),
              })
            }
          />
        </div>
        {childMsg ? (
          <p className="mt-2 text-sm font-bold text-[var(--mint)]">
            {childMsg}
          </p>
        ) : null}
        <ul className="mt-3 space-y-2">
          {childList.map((c) => (
            <li
              key={c.id}
              className="rounded-xl bg-[var(--surface)] px-4 py-3"
            >
              <div className="flex flex-wrap items-center gap-2">
                <input
                  {...FIELDS.renameChild.name}
                  type="text"
                  aria-label={`${c.name}の名前`}
                  value={renameDrafts[c.id] ?? c.name}
                  onChange={(e) =>
                    setRenameDrafts((prev) => ({
                      ...prev,
                      [c.id]: e.target.value,
                    }))
                  }
                  className="min-h-[44px] w-32 rounded-lg bg-[var(--surface-2)] px-3 py-2 font-extrabold text-[var(--text)] outline-none"
                />
                <span className="text-sm font-bold tabular-nums text-[var(--dim)]">
                  ★{c.balance}ポイント
                  {c.pending_count > 0
                    ? ` ・ 確認待ち${c.pending_count}件`
                    : ""}
                </span>
                <button
                  type="button"
                  aria-label={`${c.name}の名前を変更`}
                  disabled={
                    renameChild.isPending ||
                    !(renameDrafts[c.id] ?? c.name).trim() ||
                    (renameDrafts[c.id] ?? c.name).trim() === c.name
                  }
                  onClick={() => {
                    setChildMsg(null);
                    renameChild.mutate({
                      id: c.id,
                      name: (renameDrafts[c.id] ?? c.name).trim(),
                    });
                  }}
                  className="min-h-[40px] rounded-full bg-[var(--surface-2)] px-3 text-sm font-extrabold text-[var(--dim)] disabled:opacity-50"
                >
                  変更
                </button>
                {c.id !== childId ? (
                  <button
                    type="button"
                    aria-label={`${c.name}に切り替え`}
                    onClick={() => onSelectChild(c.id)}
                    className="min-h-[40px] rounded-full bg-[var(--surface-2)] px-3 text-sm font-extrabold text-[var(--pink-deep)]"
                  >
                    切り替え
                  </button>
                ) : (
                  <span className="rounded-full bg-[var(--pink)] px-3 py-1 text-xs font-extrabold text-[#4a1030]">
                    表示中
                  </span>
                )}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span className="text-sm font-bold text-[var(--dim)]">
                  背景の色
                </span>
                {CHILD_THEME_COLORS.map((col) => (
                  <button
                    key={col.value}
                    type="button"
                    aria-label={`${c.name}の背景の色を${col.label}に変更`}
                    aria-pressed={c.theme_color === col.value}
                    disabled={setChildColor.isPending}
                    onClick={() => {
                      setChildMsg(null);
                      setChildColor.mutate({ id: c.id, color: col.value });
                    }}
                    className={`flex min-h-[36px] items-center gap-1 rounded-full px-3 text-sm font-extrabold disabled:opacity-50 ${
                      c.theme_color === col.value
                        ? "bg-[var(--surface-2)] text-[var(--text)] ring-2 ring-[var(--pink-deep)]"
                        : "bg-[var(--surface-2)] text-[var(--dim)]"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="inline-block h-4 w-4 rounded-full border border-black/10"
                      style={{ backgroundColor: col.swatch }}
                    />
                    {col.label}
                  </button>
                ))}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span className="text-sm font-bold text-[var(--dim)]">
                  キャラ
                </span>
                {CHILD_CHARACTERS.map((ch) => (
                  <button
                    key={ch.value}
                    type="button"
                    aria-label={`${c.name}のキャラを${ch.label}に変更`}
                    aria-pressed={c.character === ch.value}
                    disabled={setChildCharacter.isPending}
                    onClick={() => {
                      setChildMsg(null);
                      setChildCharacter.mutate({
                        id: c.id,
                        character: ch.value,
                      });
                    }}
                    className={`flex min-h-[36px] items-center gap-1.5 rounded-full px-3 text-sm font-extrabold disabled:opacity-50 ${
                      c.character === ch.value
                        ? "bg-[var(--surface-2)] text-[var(--text)] ring-2 ring-[var(--pink-deep)]"
                        : "bg-[var(--surface-2)] text-[var(--dim)]"
                    }`}
                  >
                    {ch.value === "noa" ? (
                      <NoaMascot size={22} animate={false} />
                    ) : (
                      <KirbyMascot size={22} animate={false} />
                    )}
                    {ch.label}
                  </button>
                ))}
              </div>
              {childList.length > 1 ? (
                confirmDeleteId === c.id ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-[var(--accent)]">
                      {c.name}のデータを全部消します。いいですか？
                    </span>
                    <button
                      type="button"
                      aria-label={`${c.name}を本当に削除`}
                      disabled={deleteChild.isPending}
                      onClick={() => {
                        setChildMsg(null);
                        deleteChild.mutate(c.id);
                      }}
                      className="min-h-[40px] rounded-full bg-[var(--accent)] px-3 text-sm font-extrabold text-white disabled:opacity-50"
                    >
                      削除
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(null)}
                      className="min-h-[40px] rounded-full bg-[var(--surface-2)] px-3 text-sm font-extrabold text-[var(--dim)]"
                    >
                      やめる
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    aria-label={`${c.name}を削除`}
                    onClick={() => setConfirmDeleteId(c.id)}
                    className="mt-2 min-h-[36px] rounded-full bg-[var(--surface-2)] px-3 text-sm font-extrabold text-[var(--dim)]"
                  >
                    削除
                  </button>
                )
              ) : null}
            </li>
          ))}
        </ul>
        {childList.length < MAX_CHILDREN ? (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl bg-[var(--surface)] p-4">
            <input
              {...FIELDS.addChild.name}
              type="text"
              aria-label="追加する子どもの名前"
              placeholder="例：千華"
              value={newChildName}
              onChange={(e) => setNewChildName(e.target.value)}
              className="min-h-[44px] w-40 rounded-lg bg-[var(--surface-2)] px-3 py-2 font-bold text-[var(--text)] outline-none"
            />
            <button
              type="button"
              disabled={!newChildName.trim() || addChild.isPending}
              onClick={() => {
                setChildMsg(null);
                addChild.mutate();
              }}
              className="min-h-[44px] rounded-full bg-[var(--gold)] px-5 font-extrabold text-[#4a3200] disabled:opacity-50"
            >
              子どもを追加
            </button>
          </div>
        ) : (
          <p className="mt-3 rounded-xl bg-[var(--surface)] p-4 text-sm font-bold text-[var(--dim)]">
            {MAX_CHILDREN}人までです。
          </p>
        )}
      </section>


      {/* PIN management */}
      <section className="mt-8" aria-label="PIN設定">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-extrabold">保護者PIN</h2>
          <HelpButton
            label="保護者PINの説明"
            onClick={() =>
              setHelp({
                title: "保護者PIN",
                body: (
                  <p>
                    {s.hasPin
                      ? "PIN設定済み。承認・却下・ゲーム開始・設定変更に必要です。"
                      : "未設定。設定すると承認・却下・ゲーム開始・設定変更に必要になります。"}
                  </p>
                ),
              })
            }
          />
        </div>
        <div className="mt-3 rounded-xl bg-[var(--surface)] p-4">
          <label className="mt-3 block">
            <span className="text-sm font-bold text-[var(--dim)]">
              新しいPIN（4桁）
            </span>
            <input
              type="text"
              inputMode="numeric"
              autoComplete="off"
              maxLength={4}
              aria-label="新しいPIN（4桁）"
              value={newPin}
              onChange={(e) =>
                setNewPin(e.target.value.replace(/\D/g, "").slice(0, 4))
              }
              className="mt-1 w-32 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-lg font-extrabold tabular-nums tracking-[0.4em] text-[var(--text)] outline-none"
            />
          </label>
          {pinMsg ? (
            <p className="mt-2 text-sm font-bold text-[var(--mint)]">
              {pinMsg}
            </p>
          ) : null}
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              disabled={newPin.length !== 4 || setPinMutation.isPending}
              onClick={() => {
                setPinMsg(null);
                setPinMutation.mutate(newPin);
              }}
              className="min-h-[48px] flex-1 rounded-full bg-[var(--gold)] font-extrabold text-[#4a3200] disabled:opacity-50"
            >
              設定
            </button>
            {s.hasPin ? (
              <button
                type="button"
                disabled={setPinMutation.isPending}
                onClick={() => {
                  setPinMsg(null);
                  setPinMutation.mutate(null);
                }}
                className="min-h-[48px] flex-1 rounded-full bg-[var(--surface-2)] font-extrabold text-[var(--dim)] disabled:opacity-50"
              >
                解除
              </button>
            ) : null}
          </div>
        </div>
      </section>

      {/* Data export (migration to the new system) */}
      <section className="mt-8" aria-label="データ書き出し">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-extrabold">データ書き出し</h2>
          <HelpButton
            label="データ書き出しの説明"
            onClick={() =>
              setHelp({
                title: "データ書き出し",
                body: (
                  <p>
                    全データを移行用JSON（minna-benkyo-points-export.json）でダウンロードします。PINは含まれません。
                  </p>
                ),
              })
            }
          />
        </div>
        <div className="mt-3 rounded-xl bg-[var(--surface)] p-4">
          <button
            type="button"
            disabled={exportMutation.isPending}
            onClick={() => {
              setExportMsg(null);
              exportMutation.mutate();
            }}
            className="min-h-[48px] w-full rounded-full bg-[var(--gold)] font-extrabold text-[#4a3200] disabled:opacity-50"
          >
            {exportMutation.isPending
              ? "書き出し中…"
              : "JSONをダウンロード"}
          </button>
          {exportMsg ? (
            <p className="mt-2 text-sm font-bold text-[var(--dim)]">
              {exportMsg}
            </p>
          ) : null}
        </div>
      </section>
      {viewingSession ? (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-label="写真とポイントの確認"
          onClick={() => setViewingSession(null)}
        >
          <div
            className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-[var(--radius)] bg-[var(--surface)] p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="text-base font-extrabold">確認</p>
            <p className="mt-2 font-bold">
              {viewingSession.subject}
              {sessionUnitLabel(viewingSession)
                ? `・${sessionUnitLabel(viewingSession)}`
                : ""}{" "}
              {viewingSession.minutes}分
              <span className="ml-2 text-sm font-bold text-[var(--dim)]">
                {formatDay(viewingSession.local_date)}
              </span>
            </p>
            {viewingSession.proof_photo_url ? (
              <img
                src={viewingSession.proof_photo_url}
                alt={`${viewingSession.subject}の写真`}
                className="mt-3 max-h-[45vh] w-full rounded-xl bg-[var(--surface-2)] object-contain"
              />
            ) : null}
            {viewingSession.hensachi_report_url ? (
              <div className="mt-3">
                <p className="text-sm font-bold text-[var(--dim)]">
                  成績表PDF
                </p>
                <PdfViewer
                  src={viewingSession.hensachi_report_url}
                  ariaLabel="模試の成績表PDF"
                  className="mt-1"
                  labels={{
                    loading: "読み込み中…",
                    loadError: "PDFを読み込めませんでした",
                    pageError: "ページを表示できませんでした",
                    previousPage: "前のページ",
                    nextPage: "次のページ",
                    pageIndicator: (p, t) => `${p} / ${t} ページ`,
                    navigationAriaLabel: "成績表のページ切り替え",
                    pageAriaLabel: (p) => `成績表 ${p}ページ目`,
                  }}
                />
              </div>
            ) : null}
            <div className="mt-3 rounded-xl bg-[var(--surface-2)] p-3">
              <p className="flex items-center gap-1 font-extrabold text-[var(--gold-text)]">
                <StarIcon size={18} /> 合計 {viewingSession.points}ポイント
              </p>
              {viewingSession.day_bonus_points > 0 ? (
                <p className="mt-1 text-sm font-bold text-[var(--dim)]">
                  {viewingSession.day_type === "weekend"
                    ? "土日・祝日"
                    : "平日"}
                  ボーナス +{viewingSession.day_bonus_points}込み
                </p>
              ) : null}
              {viewingSession.target_minutes != null ? (
                <p className="mt-1 text-sm font-bold text-[var(--dim)]">
                  目標{viewingSession.target_minutes}分 →{" "}
                  {viewingSession.minutes}分
                  {viewingSession.bonus_points > 0
                    ? ` ・ スピード +${viewingSession.bonus_points}`
                    : ""}
                </p>
              ) : null}
              {viewingSession.quiz_score != null ? (
                <p className="mt-1 text-sm font-bold text-[var(--dim)]">
                  小テスト {viewingSession.quiz_score}点
                  {viewingSession.quiz_bonus_points > 0
                    ? ` ・ ボーナス +${viewingSession.quiz_bonus_points}`
                    : "（対象外）"}
                </p>
              ) : null}
              {viewingSession.hensachi != null ? (
                <p className="mt-1 text-sm font-bold text-[var(--dim)]">
                  模試の偏差値 {viewingSession.hensachi}
                  {viewingSession.hensachi_bonus_points > 0
                    ? ` ・ ボーナス +${viewingSession.hensachi_bonus_points}`
                    : "（対象外）"}
                </p>
              ) : null}
              {viewingSession.handwriting_score != null ? (
                <>
                  <p className="mt-2 font-extrabold">
                    字のスコア：
                    <span className="text-xl text-[var(--pink-deep)]">
                      {" "}
                      {viewingSession.handwriting_score}点
                    </span>
                    <span className="ml-2 text-sm">
                      {viewingSession.handwriting_score >= s.neatThreshold
                        ? "基準クリア"
                        : "基準未満"}
                    </span>
                  </p>
                  {viewingSession.handwriting_comment ? (
                    <p className="mt-1 text-sm text-[var(--dim)]">
                      {viewingSession.handwriting_comment}
                    </p>
                  ) : null}
                  <p className="mt-1 text-xs text-[var(--dim)]">
                    採点はアプリ。承認は内容を見て判断してください。
                  </p>
                </>
              ) : viewingSession.proof_photo_url ? (
                <>
                  <p className="mt-2 text-sm font-bold text-[var(--dim)]">
                    字のスコアなし
                  </p>
                  {rescoreError ? (
                    <p className="mt-1 text-sm font-bold text-[var(--accent)]">
                      {rescoreError}
                    </p>
                  ) : null}
                  <button
                    type="button"
                    aria-label={`${viewingSession.subject} ${viewingSession.minutes}分のつけ直す`}
                    disabled={scorePending || rescoringId === viewingSession.id}
                    onClick={() => startRescore(viewingSession)}
                    className="mt-2 min-h-[44px] rounded-full bg-[var(--surface)] px-4 font-extrabold text-[var(--pink-deep)] disabled:opacity-50"
                  >
                    {rescoringId === viewingSession.id || scorePending
                      ? "採点中…"
                      : "つけ直す"}
                  </button>
                </>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => {
                setPhotoChecked((prev) => ({
                  ...prev,
                  [viewingSession.id]: true,
                }));
                setViewingSession(null);
              }}
              className="mt-4 min-h-[48px] w-full rounded-full bg-[var(--gold)] font-extrabold text-[#4a3200]"
            >
              確認した
            </button>
            <button
              type="button"
              onClick={() => setViewingSession(null)}
              className="mt-2 min-h-[44px] w-full rounded-full bg-[var(--surface-2)] font-extrabold text-[var(--dim)]"
            >
              とじる
            </button>
          </div>
        </div>
      ) : null}
      {help ? <HelpModal help={help} onClose={() => setHelp(null)} /> : null}
    </div>
  );
}
