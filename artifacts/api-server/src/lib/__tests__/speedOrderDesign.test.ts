import { describe, expect, it } from "vitest";
import { parseSpeedOrderDesign, parseSpeedOrderDesigns, SPEED_ORDER_ICONS } from "../speedOrderDesign";

describe("register position appearance", () => {
  it("accepts independent color, icon and catalog-thumbnail choice", () => {
    expect(parseSpeedOrderDesign({ color: "#FAEA22", icon: "shopping-bag", showThumbnail: true }))
      .toEqual({ color: "#faea22", icon: "shopping-bag", showThumbnail: true });
    expect(parseSpeedOrderDesign({ color: null, icon: null, showThumbnail: false }))
      .toEqual({ color: null, icon: null, showThumbnail: false });
    for (const icon of SPEED_ORDER_ICONS) expect(parseSpeedOrderDesign({ color: null, icon, showThumbnail: true })).toBeDefined();
  });

  it("rejects untrusted CSS, markup, URLs, fields and malformed values", () => {
    for (const color of ["red", "#fff", "#abcdef12", "url(https://x)", "#ABCDEF;", 123])
      expect(parseSpeedOrderDesign({ color, icon: null, showThumbnail: false })).toBeUndefined();
    for (const icon of ["https://x", "<svg/>", "constructor", "__proto__", "not-bundled"])
      expect(parseSpeedOrderDesign({ color: null, icon, showThumbnail: true })).toBeUndefined();
    expect(parseSpeedOrderDesign({ color: null, icon: null, showThumbnail: "true" })).toBeUndefined();
    expect(parseSpeedOrderDesign({ color: null, icon: null })).toBeUndefined();
    expect(parseSpeedOrderDesign({ color: null, icon: null, showThumbnail: true, imageUrl: "https://x" })).toBeUndefined();
  });

  it("reads only legitimate positions and ignores corrupted stored settings", () => {
    const design = { color: "#123456", icon: "star", showThumbnail: true };
    expect(parseSpeedOrderDesigns({ 0: design, 1: "bad", 9: design, 11: design, 12: design, "-1": design }, 12))
      .toEqual({ 0: design, 9: design, 11: design });
    expect(parseSpeedOrderDesigns({ 0: design, 9: design }, 9)).toEqual({ 0: design });
    expect(parseSpeedOrderDesigns(null, 12)).toEqual({});
  });
});
