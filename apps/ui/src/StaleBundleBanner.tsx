import { useEffect, useState, useSyncExternalStore, type JSX } from "react";
import { getSessionExpired, SESSION_EXPIRED_MESSAGE, subscribeSessionExpired } from "./transport/http";
import {
  STALE_BUNDLE_MESSAGE,
  STALE_BUNDLE_POLL_MS,
  defaultStaleBundleCheck,
} from "./staleBundle";
import { isDocumentVisible, onVisibilityChange } from "./visibility";
import { startVisiblePoll } from "./mc/visiblePoll";

export function StaleBundleBannerView(props: {
  stale: boolean;
  sessionExpired?: boolean;
  onReload?: () => void;
}): JSX.Element | null {
  if (!props.stale && !props.sessionExpired) return null;
  return (
    <div
      className="stale-bundle-banner"
      data-testid="stale-bundle-banner"
      role="status"
    >
      <span>{props.sessionExpired ? SESSION_EXPIRED_MESSAGE : STALE_BUNDLE_MESSAGE}</span>
      <button
        type="button"
        className="stale-bundle-reload"
        data-testid="stale-bundle-reload"
        onClick={() => {
          if (props.onReload) props.onReload();
          else if (typeof window !== "undefined") window.location.reload();
        }}
      >
        Reload
      </button>
    </div>
  );
}

export function StaleBundleBanner(props: {
  check?: () => Promise<boolean>;
  pollMs?: number;
  onReload?: () => void;
}): JSX.Element | null {
  const [stale, setStale] = useState(false);
  const sessionExpired = useSyncExternalStore(subscribeSessionExpired, getSessionExpired, () => false);
  const check = props.check;
  const pollMs = props.pollMs;
  const onReload = props.onReload;

  useEffect(() => {
    if (stale) return;
    const runCheck = check ?? defaultStaleBundleCheck();
    let cancelled = false;
    const tick = () => {
      void runCheck()
        .then((next) => {
          if (!cancelled && next) setStale(true);
        })
        .catch(() => {
          // Fail open: a probe error must not claim the window is stale.
        });
    };
    const stop = startVisiblePoll({
      tick,
      isVisible: isDocumentVisible,
      onVisibilityChange,
      pollMs: pollMs ?? STALE_BUNDLE_POLL_MS,
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [check, pollMs, stale]);

  return <StaleBundleBannerView stale={stale} sessionExpired={sessionExpired} onReload={onReload} />;
}
