// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ScreenPrivacyProtection from "../privacy/ScreenPrivacyProtection";
import type { CaptureDetectionAdapter, CaptureSignalSnapshot } from "@/lib/screenCaptureDetection";

class FakeDetector implements CaptureDetectionAdapter {
  private listeners = new Set<() => void>();
  snapshot: CaptureSignalSnapshot = { status: "inactive", source: "browser_display_capture", limitation: "test limitation" };
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  beginCapture = async () => ({} as MediaStream);
  checkAgain = () => this.snapshot;
  set(status: CaptureSignalSnapshot["status"]) {
    this.snapshot = { ...this.snapshot, status };
    for (const listener of this.listeners) listener();
  }
}

describe("ScreenPrivacyProtection", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function render(detector: FakeDetector, mode: "off" | "sensitive" | "all" = "sensitive", protectedScreen = true, child = <button type="button">Operational control</button>) {
    act(() => root.render(<ScreenPrivacyProtection detector={detector} mode={mode} protectedScreen={protectedScreen}>{child}</ScreenPrivacyProtection>));
  }

  it("does nothing when the tenant feature is disabled", () => {
    const detector = new FakeDetector();
    detector.set("active");
    render(detector, "off");
    expect(host.querySelector('[data-testid="screen-privacy-overlay"]')).toBeNull();
  });

  it("conceals content, removes it from accessibility, and focuses the lock action", () => {
    const detector = new FakeDetector();
    render(detector);
    act(() => detector.set("active"));
    const overlay = host.querySelector<HTMLElement>('[data-testid="screen-privacy-overlay"]');
    const content = host.querySelector<HTMLElement>('[data-testid="screen-privacy-content"]');
    const button = overlay?.querySelector("button");
    expect(overlay?.getAttribute("role")).toBe("alertdialog");
    expect(content?.getAttribute("aria-hidden")).toBe("true");
    expect(content?.inert).toBe(true);
    expect(document.activeElement).toBe(button);
    expect(overlay?.textContent).toContain("Screen Privacy Protection");
  });

  it("stays locked while capture remains active and restores only after an ended signal", () => {
    const detector = new FakeDetector();
    render(detector);
    act(() => detector.set("active"));
    const check = () => host.querySelector<HTMLButtonElement>('[data-testid="screen-privacy-overlay"] button')!;
    act(() => check().click());
    expect(host.querySelector('[data-testid="screen-privacy-overlay"]')).not.toBeNull();
    act(() => detector.set("inactive"));
    expect(host.querySelector('[data-testid="screen-privacy-overlay"]')).not.toBeNull();
    act(() => check().click());
    expect(host.querySelector('[data-testid="screen-privacy-overlay"]')).toBeNull();
  });

  it("explains unknown state and preserves mounted operational work", () => {
    const detector = new FakeDetector();
    const unmounted = vi.fn();
    function OperationalWork() {
      // Deliberately verify the lock overlays rather than unmounting checkout/POS work.
      return <input defaultValue="unsaved order" ref={element => { if (!element) unmounted(); }} />;
    }
    render(detector, "all", true, <OperationalWork />);
    act(() => detector.set("active"));
    act(() => detector.set("unknown"));
    const button = host.querySelector<HTMLButtonElement>('[data-testid="screen-privacy-overlay"] button')!;
    act(() => button.click());
    expect(host.textContent).toContain("cannot currently determine");
    expect(host.querySelector<HTMLInputElement>('input')?.value).toBe("unsaved order");
    expect(unmounted).not.toHaveBeenCalled();
  });

  it("renders a full-viewport responsive overlay for mobile and desktop widths", () => {
    const detector = new FakeDetector();
    for (const width of [390, 1440]) {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
      render(detector);
      act(() => detector.set("active"));
      expect(host.querySelector('[data-testid="screen-privacy-overlay"]')?.className).toContain("fixed inset-0");
      act(() => { detector.set("inactive"); host.querySelector<HTMLButtonElement>('[data-testid="screen-privacy-overlay"] button')?.click(); });
    }
  });
});
