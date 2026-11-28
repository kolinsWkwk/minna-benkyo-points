// Japanese day kinds for calendar coloring: mirrors the server's
// day-type rules (fixed holidays, Happy Mondays, equinoxes, citizens'
// holidays, substitute holidays). The server stays the source of truth
// for bonus points; this only drives how days are tinted.

export type DayKind = "weekday" | "saturday" | "sunday" | "holiday";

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

const cache = new Map<number, Set<string>>();

function japaneseHolidays(year: number): Set<string> {
  const cached = cache.get(year);
  if (cached) return cached;
  const set = new Set<string>();
  const add = (month: number, day: number) =>
    set.add(dateKey(year, month, day));
  add(1, 1);
  add(1, nthWeekdayDay(year, 1, 1, 2));
  add(2, 11);
  add(2, 23);
  add(
    3,
    Math.floor(
      20.8431 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4),
    ),
  );
  add(4, 29);
  add(5, 3);
  add(5, 4);
  add(5, 5);
  add(7, nthWeekdayDay(year, 7, 1, 3));
  add(8, 11);
  add(9, nthWeekdayDay(year, 9, 1, 3));
  add(
    9,
    Math.floor(
      23.2488 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4),
    ),
  );
  add(10, nthWeekdayDay(year, 10, 1, 2));
  add(11, 3);
  add(11, 23);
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
  cache.set(year, set);
  return set;
}

export function dayKindOf(localDate: string): DayKind {
  const d = new Date(`${localDate}T00:00:00`);
  const dow = d.getDay();
  if (dow === 0) return "sunday";
  if (dow === 6) return "saturday";
  return japaneseHolidays(d.getFullYear()).has(localDate)
    ? "holiday"
    : "weekday";
}
