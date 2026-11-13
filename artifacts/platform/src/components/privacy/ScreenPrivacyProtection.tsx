import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { getScreenCaptureDetector, type CaptureDetectionAdapter, type CaptureSignalSnapshot } from "@/lib/screenCaptureDetection";
import type { ScreenPrivacyMode } from "@/lib/screenPrivacyPolicy";

type Props = {
  children: ReactNode;
  mode: ScreenPrivacyMode;
  protectedScreen: boolean;
  detector?: CaptureDetectionAdapter;
  onCaptureEvent?: (event: "detected" | "ended") => void;
};

export default function ScreenPrivacyProtection({ children, mode, protectedScreen, detector = getScreenCaptureDetector(), onCaptureEvent }: Props) {
  const signal = useSyncExternalStore(detector.subscribe, detector.getSnapshot, detector.getSnapshot);
  const [locked, setLocked] = useState(false);
  const [checkResult, setCheckResult] = useState<CaptureSignalSnapshot | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const checkButtonRef = useRef<HTMLButtonElement>(null);
  const priorFocusRef = useRef<HTMLElement | null>(null);
  const enabledHere = mode !== "off" && protectedScreen;

  useEffect(() => {
    if (!enabledHere) {
      setLocked(false);
      setCheckResult(null);
      return;
    }
    if (signal.status === "active" && !locked) {
      priorFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setLocked(true);
      setCheckResult(signal);
      onCaptureEvent?.("detected");
    }
  }, [enabledHere, locked, onCaptureEvent, signal]);

  useEffect(() => {
    const content = contentRef.current;
    if (content) content.inert = locked;
    if (locked) {
      checkButtonRef.current?.focus();
    } else if (priorFocusRef.current?.isConnected) {
      priorFocusRef.current.focus();
      priorFocusRef.current = null;
    }
  }, [locked]);

  const checkAgain = () => {
    const current = detector.checkAgain();
    setCheckResult(current);
    if (current.status === "inactive") {
      setLocked(false);
      onCaptureEvent?.("ended");
    }
  };

  const statusMessage = checkResult?.status === "active"
    ? "The MyOrder.fun browser capture track is still active. Stop sharing or recording before checking again."
    : checkResult?.status === "unknown"
      ? "MyOrder.fun cannot currently determine whether the browser capture track has ended. Content remains hidden. This does not indicate detection of external recording software."
      : checkResult?.status === "unsupported"
        ? "This browser cannot evaluate MyOrder.fun browser capture tracks. Content remains hidden because the prior capture state cannot be verified."
        : "After stopping the MyOrder.fun screen capture, select Check Again to restore this page.";

  return (
    <div className="screen-privacy-boundary min-h-screen" data-screen-privacy-mode={mode} data-screen-privacy-locked={locked ? "true" : "false"}>
      <div ref={contentRef} aria-hidden={locked ? true : undefined} className={locked ? "screen-privacy-locked-content" : undefined} data-testid="screen-privacy-content">
        {children}
      </div>
      {locked && (
        <section className="fixed inset-0 z-[10000] flex min-h-[100dvh] items-center justify-center overflow-auto bg-background p-4 text-foreground sm:p-8" role="alertdialog" aria-modal="true" aria-labelledby="screen-privacy-title" aria-describedby="screen-privacy-description screen-privacy-restore" data-testid="screen-privacy-overlay">
          <div className="w-full max-w-xl rounded-2xl border border-border bg-card p-6 text-center shadow-2xl sm:p-10">
            <h1 id="screen-privacy-title" className="text-2xl font-semibold tracking-tight sm:text-3xl">Screen Privacy Protection</h1>
            <p id="screen-privacy-description" className="mt-5 text-sm leading-6 text-muted-foreground sm:text-base">Screen capture or recording activity was detected. To protect sensitive information, this page has been temporarily hidden.</p>
            <p id="screen-privacy-restore" className="mt-4 text-sm leading-6 text-muted-foreground sm:text-base">To restore access, stop screen recording or screen sharing, return to this page, and select Check Again.</p>
            <p className="mt-4 text-xs leading-5 text-muted-foreground" aria-live="polite">{statusMessage}</p>
            <button ref={checkButtonRef} type="button" onClick={checkAgain} className="mt-6 min-h-12 rounded-lg bg-primary px-6 py-3 font-semibold text-primary-foreground outline-none ring-offset-background focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2">Check Again</button>
          </div>
        </section>
      )}
    </div>
  );
}
