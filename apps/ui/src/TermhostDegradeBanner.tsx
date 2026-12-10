import { useEffect, useState } from "react";
import { getTransport } from "./transport";

/** "Terminal host unavailable" strip. Subscribes itself so any shell can mount it. */
export function TermhostDegradeBanner() {
  const [reason, setReason] = useState<string | null>(null);
  useEffect(() => {
    const unlistenPromise = getTransport().subscribe("termhost:degraded", (payload) => {
      setReason((payload as string) || "Unknown startup error");
    });
    return () => {
      unlistenPromise.then((unlisten) => unlisten());
    };
  }, []);
  if (!reason) return null;
  return (
    <div className="termhost-degrade-banner" role="status">
      <span>
        Terminal host unavailable — running locally. Terminals will not survive an app restart.
        <span className="termhost-degrade-reason"> {reason}</span>
      </span>
      <button type="button" className="termhost-degrade-dismiss" aria-label="Dismiss terminal host warning" onClick={() => setReason(null)}>×</button>
    </div>
  );
}

