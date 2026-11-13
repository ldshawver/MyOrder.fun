export type CaptureSignalStatus = "unsupported" | "inactive" | "active" | "unknown";

export type CaptureSignalSnapshot = {
  status: CaptureSignalStatus;
  source: "browser_display_capture";
  limitation: string;
};

export interface CaptureDetectionAdapter {
  getSnapshot(): CaptureSignalSnapshot;
  subscribe(listener: () => void): () => void;
  beginCapture(): Promise<MediaStream>;
  checkAgain(): CaptureSignalSnapshot;
}

type DisplayMediaDevices = Pick<MediaDevices, "getDisplayMedia">;

const LIMITATION = "Only screen capture started through MyOrder.fun can be detected. External recording software, operating-system screenshots, cameras, and captures started by other applications are not detectable by this web app.";

export class BrowserDisplayCaptureDetector implements CaptureDetectionAdapter {
  private readonly mediaDevices: DisplayMediaDevices | null;
  private readonly listeners = new Set<() => void>();
  private readonly tracks = new Set<MediaStreamTrack>();
  private snapshot: CaptureSignalSnapshot;
  private captureStarted = false;

  constructor(mediaDevices: DisplayMediaDevices | null = typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function" ? navigator.mediaDevices : null) {
    this.mediaDevices = mediaDevices;
    this.snapshot = { status: mediaDevices ? "inactive" : "unsupported", source: "browser_display_capture", limitation: LIMITATION };
  }

  getSnapshot = (): CaptureSignalSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private publish(status: CaptureSignalStatus) {
    if (this.snapshot.status === status) return;
    this.snapshot = { ...this.snapshot, status };
    for (const listener of this.listeners) listener();
  }

  private reconcile(): CaptureSignalSnapshot {
    if (!this.mediaDevices) {
      this.publish("unsupported");
      return this.snapshot;
    }
    try {
      const tracks = [...this.tracks];
      if (tracks.some(track => track.readyState === "live")) this.publish("active");
      else this.publish(this.captureStarted ? "inactive" : "inactive");
    } catch {
      this.publish("unknown");
    }
    return this.snapshot;
  }

  async beginCapture(): Promise<MediaStream> {
    if (!this.mediaDevices) {
      this.publish("unsupported");
      throw new Error("Browser display capture is not supported on this device.");
    }
    const stream = await this.mediaDevices.getDisplayMedia({ video: true, audio: false });
    const videoTracks = stream.getVideoTracks();
    this.captureStarted = true;
    if (videoTracks.length === 0) {
      this.publish("unknown");
      return stream;
    }
    for (const track of videoTracks) {
      this.tracks.add(track);
      track.addEventListener("ended", () => { void this.reconcile(); }, { once: true });
    }
    this.reconcile();
    return stream;
  }

  checkAgain = (): CaptureSignalSnapshot => this.reconcile();
}

let browserDetector: BrowserDisplayCaptureDetector | null = null;

export function getScreenCaptureDetector(): BrowserDisplayCaptureDetector {
  browserDetector ??= new BrowserDisplayCaptureDetector();
  return browserDetector;
}

export function startMyOrderScreenCapture(): Promise<MediaStream> {
  return getScreenCaptureDetector().beginCapture();
}

export const screenCaptureDetectionLimitation = LIMITATION;
