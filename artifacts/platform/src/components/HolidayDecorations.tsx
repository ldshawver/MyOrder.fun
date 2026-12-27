import { type CSSProperties, type ReactNode } from "react";
import { useAuth } from "@clerk/react";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import "./holiday-decorations.css";

const motifs = {
  christmas: ["🎄", "🎁", "✦"],
  halloween: ["🕸", "🎃", "🕷"],
  easter: ["🥚", "🐇", "🌱"],
  valentines: ["♥", "♡", "♥"],
  independence: ["★", "✦", "★"],
  memorial: ["★", "✦", "★"],
  thanksgiving: ["🍁", "🎃", "🍂"],
  newyear: ["✦", "★", "✧"],
  labor: ["★", "✦", "★"],
  juneteenth: ["✦", "★", "✦"],
} as const;

export type HolidayTheme = keyof typeof motifs;
export const holidayDisplayKey = ["holiday-decorations"] as const;
type NewYearPair = { current: number; upcoming: number };
type Display = { theme: HolidayTheme | null; animated: boolean; newYear?: NewYearPair };

const newYearDigits: Record<string, readonly string[]> = {
  0: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  1: ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  2: ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  3: ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  4: ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  5: ["11111", "10000", "10000", "11110", "00001", "00001", "11110"],
  6: ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
  7: ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  8: ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  9: ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
};

// Preview and older API responses can derive the same calendar pair locally.
export function previewNewYearYears(timezone = "America/Los_Angeles", now = new Date()): NewYearPair {
  const options = { year: "numeric", month: "numeric", day: "numeric" } as const;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", { ...options, timeZone: timezone });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    formatter = new Intl.DateTimeFormat("en-US", { ...options, timeZone: "America/Los_Angeles" });
  }
  const parts = formatter.formatToParts(now);
  const value = (type: string) => Number(parts.find(part => part.type === type)?.value);
  const year = value("year");
  const upcoming = value("month") === 1 && value("day") === 1 ? year : year + 1;
  return { current: upcoming - 1, upcoming };
}

function YearDigits({ year, className }: { year: number; className: string }) {
  return (
    <div className={`newyear-year ${className}`} data-year={year}>
      {String(year).split("").map((digit, digitIndex) => (
        <div key={digitIndex} className="newyear-digit">
          {newYearDigits[digit]?.flatMap((line, row) =>
            Array.from(line, (bulb, column) => bulb === "1" ? (
              <span key={row + "-" + column} style={{ gridRow: row + 1, gridColumn: column + 1 }} />
            ) : null),
          )}
        </div>
      ))}
    </div>
  );
}

function NewYearLights({ years, animated }: { years: NewYearPair; animated: boolean }) {
  return (
    <div className="newyear-lights">
      <div className="newyear-year-stack">
        <YearDigits year={years.upcoming} className="newyear-upcoming" />
        {animated && <YearDigits year={years.current} className="newyear-current" />}
      </div>
    </div>
  );
}

function NewYearBottle({ side }: { side: "left" | "right" }) {
  return (
    <div className={`holiday-corner holiday-corner-${side} newyear-corner`}>
      <div className="newyear-bottle">
        <span className="newyear-bottle-body" />
        <div className="newyear-burst">
          <span>✦</span><span>★</span><span>✧</span>
        </div>
      </div>
    </div>
  );
}

export function HolidayDecorationLayer({ theme, animated, newYear, preview = false, timezone }: Display & { preview?: boolean; timezone?: string }) {
  if (!theme || !Object.hasOwn(motifs, theme)) return null;
  const [left, right, particle] = motifs[theme];
  const effects = animated && ["christmas", "independence", "newyear"].includes(theme);
  const isNewYear = theme === "newyear";
  const particleCount = isNewYear ? 36 : theme === "christmas" ? 28 : 12;
  return (
    <div aria-hidden="true" className="holiday-layer" data-theme={theme} data-preview={preview || undefined} data-animated={effects || undefined}>
      {isNewYear ? <>
        <NewYearBottle side="left" />
        <NewYearBottle side="right" />
        <NewYearLights years={newYear ?? previewNewYearYears(timezone)} animated={effects} />
      </> : <>
        <span className="holiday-corner holiday-corner-left">{left}</span>
        <span className="holiday-corner holiday-corner-right">{right}</span>
        <div className="holiday-garland" />
      </>}
      <div className="holiday-side holiday-side-left"><span>{right}</span><span>{particle}</span><span>{left}</span></div>
      <div className="holiday-side holiday-side-right"><span>{left}</span><span>{particle}</span><span>{right}</span></div>
      {effects && Array.from({ length: particleCount }, (_, index) => {
        const style = {
          "--holiday-x": `${(index * 37 + 3) % 97}%`,
          "--holiday-delay": `-${(index * 13) % 23}s`,
          "--holiday-duration": `${isNewYear ? 9 + (index * 7) % 11 : 17 + (index * 7) % 8}s`,
          ...(isNewYear && { "--confetti-drift": `${(index * 29) % 121 - 60}px` }),
        } as CSSProperties;
        return <span key={index} className="holiday-particle" style={style}>{isNewYear ? null : theme === "christmas" ? "❄" : particle}</span>;
      })}
    </div>
  );
}

export function HolidayStorefront({ children }: { children: ReactNode }) {
  const [path] = useLocation();
  const { getToken, isLoaded, isSignedIn, userId, orgId } = useAuth();
  const shopping = /^\/(?:catalog(?:ue)?|cart|checkout|orders)(?:\/|$)/.test(path);
  const { data } = useQuery({
    queryKey: [...holidayDisplayKey, userId ?? null, orgId ?? null],
    enabled: shopping && isLoaded,
    staleTime: 5 * 60_000,
    refetchInterval: shopping ? 5 * 60_000 : false,
    retry: false,
    queryFn: async ({ signal }): Promise<Display> => {
      const token = isSignedIn ? await getToken() : null;
      if (isSignedIn && !token) throw new Error("Shopping session unavailable.");
      const response = await fetch(isSignedIn ? "/api/catalog/holiday-decorations" : "/api/public/holiday-decorations", {
        signal,
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      if (!response.ok) throw new Error("Decorations unavailable.");
      return response.json();
    },
  });
  const theme = shopping && data?.theme && Object.hasOwn(motifs, data.theme) ? data.theme : null;
  return (
    <div className="holiday-storefront" data-holiday={theme ?? undefined}>
      {children}
      <HolidayDecorationLayer theme={theme} animated={data?.animated === true} newYear={data?.newYear} />
    </div>
  );
}
