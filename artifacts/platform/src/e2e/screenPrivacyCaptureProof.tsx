import { createRoot } from "react-dom/client";
import { useState } from "react";
import ScreenPrivacyProtection from "@/components/privacy/ScreenPrivacyProtection";
import { startMyOrderScreenCapture } from "@/lib/screenCaptureDetection";
import "@/index.css";

declare global {
  interface Window { __myOrderPrivacyProofStream?: MediaStream; }
}

function Proof() {
  const [message, setMessage] = useState("ready");
  const start = async () => {
    try {
      window.__myOrderPrivacyProofStream = await startMyOrderScreenCapture();
      setMessage("capture-started");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "capture-failed");
    }
  };
  return (
    <ScreenPrivacyProtection mode="all" protectedScreen>
      <main className="min-h-screen p-8">
        <h1>MyOrder Screen Privacy Proof</h1>
        <p data-testid="proof-sensitive-content">Synthetic protected content</p>
        <button type="button" onClick={() => void start()}>Start MyOrder capture</button>
        <p data-testid="proof-status">{message}</p>
      </main>
    </ScreenPrivacyProtection>
  );
}

createRoot(document.getElementById("root")!).render(<Proof />);
