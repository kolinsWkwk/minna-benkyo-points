// Widget: glanceable view of every child's point balance.

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { widgetId, widgetSize } from "./spaceTarget";
import noaPhoto from "./assets/noa.png";

function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;
}

// Small pink mascot (same hand-drawn SVG character as the app).
function WidgetKirby({ size = 54 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 120 120"
      role="img"
      aria-label="ピンクのマスコット"
    >
      <ellipse cx="36" cy="105" rx="18" ry="10" fill="#f43f5e" transform="rotate(-16 36 105)" />
      <ellipse cx="84" cy="105" rx="18" ry="10" fill="#f43f5e" transform="rotate(16 84 105)" />
      <circle cx="13" cy="64" r="11" fill="#ff9ec4" />
      <circle cx="107" cy="56" r="11" fill="#ff9ec4" />
      <circle cx="60" cy="58" r="47" fill="#ffb7d5" />
      <ellipse cx="47" cy="52" rx="5.5" ry="11" fill="#1e3a8a" />
      <ellipse cx="73" cy="52" rx="5.5" ry="11" fill="#1e3a8a" />
      <ellipse cx="47" cy="47" rx="2.4" ry="4.6" fill="#ffffff" />
      <ellipse cx="73" cy="47" rx="2.4" ry="4.6" fill="#ffffff" />
      <ellipse cx="35" cy="69" rx="7.5" ry="4.2" fill="#ff7ba9" opacity="0.85" />
      <ellipse cx="85" cy="69" rx="7.5" ry="4.2" fill="#ff7ba9" opacity="0.85" />
      <path d="M53 68 Q60 78 67 68 Q60 72.5 53 68 Z" fill="#9f1239" />
      <path
        d="M102 2l3.4 7.7 8.4.8-6.3 5.6 1.9 8.2L102 19.8l-7.4 4.5 1.9-8.2-6.3-5.6 8.4-.8z"
        fill="#ffc531"
        stroke="#e8930c"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// Small カラピチのノア icon, shown next to the name of a child whose
// character is ノア: the picture the user sent, round-cropped (same
// image as the app's NoaMascot).
function WidgetNoa({ size = 20 }: { size?: number }) {
  return (
    <img
      src={noaPhoto}
      alt="カラピチのノア"
      width={size}
      height={size}
      draggable={false}
      className="inline-block rounded-full object-cover align-[-0.2em]"
      style={{ width: size, height: size }}
    />
  );
}

export function Widget() {
  const today = useMemo(localToday, []);
  const query = useQuery({
    queryKey: ["children", today],
    queryFn: () => api.listChildren({ today }),
  });
  const kids = query.data?.children ?? [];
  const large = widgetSize === "large";
  const shown = large ? kids.slice(0, 4) : kids.slice(0, 2);
  const hiddenCount = kids.length - shown.length;

  return (
    <div
      className="flex h-screen w-screen flex-col items-center justify-center bg-[#ffb7d5] p-3 text-center text-[#4a2440]"
      data-widget={widgetId ?? "default"}
      data-widget-size={widgetSize ?? "small"}
    >
      {query.isPending ? (
        <p className="text-sm text-[#9c5f83]">読み込み中…</p>
      ) : query.error || kids.length === 0 ? (
        <p className="text-sm text-[#9c5f83]">読み込めませんでした</p>
      ) : (
        <div className="flex w-full flex-col items-center gap-1">
          {large ? <WidgetKirby size={54} /> : null}
          <p className="text-xs font-bold text-[#9c5f83]">みんなのポイント</p>
          {shown.map((c) => {
            const gameMinutes =
              c.points_per_game_minute > 0
                ? Math.floor(c.balance / c.points_per_game_minute)
                : 0;
            return (
              <div key={c.id} className="w-full">
                <p
                  className={`font-extrabold tabular-nums leading-tight text-[#d61c5f] ${
                    large ? "text-4xl" : "text-2xl"
                  }`}
                >
                  <span className={large ? "text-2xl" : "text-base"}>
                    {c.character === "noa" ? (
                      <WidgetNoa size={large ? 26 : 18} />
                    ) : null}{" "}
                    {c.name}{" "}
                  </span>
                  ★{c.balance}
                  <span className="ml-1 text-sm text-[#9c5f83]">pt</span>
                </p>
                <p
                  className={`font-extrabold ${large ? "text-base" : "text-xs"}`}
                >
                  Roblox {gameMinutes}分遊べる
                  {c.pending_count > 0 ? (
                    <span className="ml-2 font-bold text-[#0277bd]">
                      確認待ち{c.pending_count}件
                    </span>
                  ) : null}
                </p>
              </div>
            );
          })}
          {hiddenCount > 0 ? (
            <p className="text-xs font-bold text-[#9c5f83]">
              ほか{hiddenCount}人
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}
