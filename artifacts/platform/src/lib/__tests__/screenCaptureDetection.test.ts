// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { BrowserDisplayCaptureDetector } from "../screenCaptureDetection";

class FakeTrack extends EventTarget {
  readyState: MediaStreamTrackState = "live";
  end() {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}

describe("browser display capture detection", () => {
  it("reports unsupported browsers without requesting camera or microphone", async () => {
    const detector = new BrowserDisplayCaptureDetector(null);
    expect(detector.getSnapshot().status).toBe("unsupported");
    await expect(detector.beginCapture()).rejects.toThrow("not supported");
  });

  it("tracks a real workflow stream from start through track end", async () => {
    const track = new FakeTrack();
    const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;
    const detector = new BrowserDisplayCaptureDetector({ getDisplayMedia: async constraints => {
      expect(constraints).toEqual({ video: true, audio: false });
      return stream;
    } } as Pick<MediaDevices, "getDisplayMedia">);

    expect(detector.getSnapshot().status).toBe("inactive");
    await detector.beginCapture();
    expect(detector.getSnapshot().status).toBe("active");
    expect(detector.checkAgain().status).toBe("active");
    track.end();
    expect(detector.checkAgain().status).toBe("inactive");
  });
});
