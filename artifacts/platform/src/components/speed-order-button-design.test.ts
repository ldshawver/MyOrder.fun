import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REGISTER_ICONS, registerButtonColors, safeRegisterThumbnail, RegisterTileContent } from "./speed-order-button-design";

describe("register button appearance", () => {
  it("bundles precisely the server-allowed icons", () => {
    const source = readFileSync(new URL("../../../api-server/src/lib/speedOrderDesign.ts", import.meta.url), "utf8");
    const names = [...source.slice(source.indexOf("export const SPEED_ORDER_ICONS"), source.indexOf("] as const;")).matchAll(/"([^"]+)"/g)].map(match => match[1]);
    expect(Object.keys(REGISTER_ICONS).sort()).toEqual(names.sort());
  });

  it("chooses accessible foreground colors and rejects invalid CSS", () => {
    expect(registerButtonColors("#ffffff")?.color).toBe("#000000");
    expect(registerButtonColors("#000000")?.color).toBe("#ffffff");
    expect(registerButtonColors("#eab308")?.color).toBe("#000000");
    expect(registerButtonColors("#1d4ed8")?.color).toBe("#ffffff");
    expect(registerButtonColors("red")).toBeUndefined();
    expect(registerButtonColors(null)).toBeUndefined();
  });

  it("uses safe existing catalog URLs only", () => {
    expect(safeRegisterThumbnail("/uploads/catalog.jpg")).toBe("/uploads/catalog.jpg");
    expect(safeRegisterThumbnail("https://example.com/a.jpg")).toBe("https://example.com/a.jpg");
    for (const unsafe of ["javascript:alert(1)", "//evil.com/x", "/\\evil.com/x", "data:image/svg+xml,test", "http://example.com/a.jpg", "https://user:pass@example.com/a"])
      expect(safeRegisterThumbnail(unsafe)).toBeNull();
  });

  it("renders the name and price with both selected icon and catalog thumbnail", () => {
    const markup = renderToStaticMarkup(createElement(RegisterTileContent, {
      name: "Sample", price: 4.5, imageUrl: "/uploads/catalog.jpg",
      design: { color: "#ffffff", icon: "star", showThumbnail: true },
    }));
    expect(markup).toContain("Sample");
    expect(markup).toContain("$4.50");
    expect(markup).toContain("<img");
    expect(markup).toContain("<svg");
    expect(markup).toContain('referrerPolicy="no-referrer"');
    const plain = renderToStaticMarkup(createElement(RegisterTileContent, {name: "Sample", price: 4.5}));
    expect(plain).not.toContain("<img");
    expect(plain).not.toContain("<svg");
  });
});
