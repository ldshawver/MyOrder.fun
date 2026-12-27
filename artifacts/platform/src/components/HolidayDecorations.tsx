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
type Display = { theme: HolidayTheme | null; animated: boolean };

const newYearDigits = {
  2: ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  0: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  7: ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
} as const;

function NewYearLights() {
  return (
    <div className="newyear-lights">
      <div className="newyear-year" data-year="2027">
        {([2, 0, 2, 7] as const).map((digit, digitIndex) => (
          <div key={digitIndex} className="newyear-digit">
            {newYearDigits[digit].flatMap((line, row) =>
              Array.from(line, (bulb, column) => bulb === "1" ? (
                <span key={`${row}-${column}`} style={{ gridRow: row + 1, gridColumn: column + 1 }} />
              ) : null),
            )}
          </div>
        ))}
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

export function HolidayDecorationLayer({ theme, animated, preview = false }: Display & { preview?: boolean }) {
  if (!theme || !Object.hasOwn(motifs, theme)) return null;
  const [left, right, particle] = motifs[theme];
  const effects = animated && ["christmas", "independence", "newyear"].includes(theme);
  const newYear = theme === "newyear";
  const particleCount = newYear ? 36 : theme === "christmas" ? 28 : 12;
  return (
    <div aria-hidden="true" className="holiday-layer" data-theme={theme} data-preview={preview || undefined} data-animated={effects || undefined}>
      {newYear ? <>
        <NewYearBottle side="left" />
        <NewYearBottle side="right" />
        <NewYearLights />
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
          "--holiday-duration": `${newYear ? 9 + (index * 7) % 11 : 17 + (index * 7) % 8}s`,
          ...(newYear && { "--confetti-drift": `${(index * 29) % 121 - 60}px` }),
        } as CSSProperties;
        return <span key={index} className="holiday-particle" style={style}>{newYear ? null : theme === "christmas" ? "❄" : particle}</span>;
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
      <HolidayDecorationLayer theme={theme} animated={data?.animated === true} />
    </div>
  );
}
