import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import type { SessionData } from "@/connected/hooks/useSessionSnapshot";
import { keepContest } from "@/connected/navigation";
import {
  canClaimIssues,
  newClaimableIssues,
  showBrowserIssueNotifications,
  syncIssuePushSubscription,
  useIssueNotifications,
} from "@/connected/issueNotifications";
import type { Issue } from "@/connected/model";

/**
 * Watches the active session for newly raised claimable issues and notifies
 * staff who can claim them.
 *
 * - Keeps the browser's Web Push subscription synced with the server when
 *   enabled so notifications arrive even when the phone is locked or closed.
 * - Falls back to in-tab `Notification` alerts when Web Push is unavailable
 *   (e.g. environments without a push service).
 * - Handles clicks from Service Worker notifications (`minsky:open-issue`
 *   messages and `?issue=` URL parameters) to open the raised issue.
 */
export function useNewIssueNotifications(
  data: SessionData,
  selectIssue: (issueId: string) => void,
): void {
  const { active, pushSubscribed } = useIssueNotifications();
  const state = data.snapshot;
  const sessionId = state?.session?.id;
  const member = state?.membership;
  const archived = Boolean(state?.event?.archived);
  const canClaim = canClaimIssues(state);
  const location = useLocation();
  const navigate = useNavigate();

  // Keep the server push subscription current whenever a claimer has alerts on.
  useEffect(() => {
    if (!canClaim || !active) return;
    void syncIssuePushSubscription();
  }, [canClaim, active, member?.user_id]);

  // Open an issue named in `?issue=` when launched from a lock-screen notification.
  const pendingDeepLink = useRef<string | undefined>(undefined);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const issueId = params.get("issue");
    if (!issueId) return;
    pendingDeepLink.current = issueId;
    const entry = keepContest(location, location.pathname);
    void navigate(entry.to, { replace: true, state: entry.state });
  }, [location, navigate]);

  useEffect(() => {
    const target = pendingDeepLink.current;
    if (!target || !state) return;
    if (state.issues.some((issue) => issue.id === target)) {
      pendingDeepLink.current = undefined;
      selectIssue(target);
    }
  }, [selectIssue, state]);

  // Listen for clicks on Service Worker notifications while a tab is already open.
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const payload: unknown = event.data;
      if (
        !payload ||
        typeof payload !== "object" ||
        !("type" in payload) ||
        payload.type !== "minsky:open-issue"
      ) {
        return;
      }
      const { issueId, sessionId: targetSession } = payload as {
        issueId?: unknown;
        sessionId?: unknown;
      };
      if (typeof targetSession === "string" && targetSession && targetSession !== data.sessionId) {
        if (typeof issueId === "string" && issueId) {
          pendingDeepLink.current = issueId;
        }
        data.selectSession(targetSession);
        return;
      }
      if (typeof issueId === "string" && issueId) {
        selectIssue(issueId);
      }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [data, selectIssue]);

  // Detect newly raised issues across snapshot updates for in-tab / fallback alerts.
  const seenRef = useRef<{ sessionId: string | undefined; issues: readonly Issue[] }>({
    sessionId: undefined,
    issues: [],
  });

  useEffect(() => {
    if (!state || !sessionId || !member) {
      return;
    }
    const previous = seenRef.current;
    if (previous.sessionId !== sessionId) {
      seenRef.current = { sessionId, issues: state.issues };
      return;
    }
    if (previous.issues === state.issues) {
      return;
    }
    const fresh = newClaimableIssues(previous.issues, state.issues, member, archived);
    seenRef.current = { sessionId, issues: state.issues };
    if (fresh.length === 0 || !active || pushSubscribed) {
      return;
    }
    showBrowserIssueNotifications(fresh, state.teams, selectIssue);
  }, [active, archived, member, pushSubscribed, selectIssue, sessionId, state]);
}
