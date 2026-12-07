import { useSyncExternalStore } from "react";
import { backend } from "@/backend";
import { can, seatOf } from "./capabilities";
import type { Issue, Membership, Snapshot, Team } from "./model";

const storageKey = "minsky-issue-notifications";
const listeners = new Set<() => void>();

export type NotificationStatus =
  | "unsupported"
  | "default"
  | "denied"
  | "on"
  | "muted";

export interface IssueNotificationState {
  readonly supported: boolean;
  readonly pushSupported: boolean;
  readonly permission: NotificationPermission | "unsupported";
  /** True when permission is granted and the user has not muted alerts. */
  readonly active: boolean;
  /** True when a Web Push subscription is registered for background/lock-screen delivery. */
  readonly pushSubscribed: boolean;
  readonly status: NotificationStatus;
  readonly busy: boolean;
  readonly error: string;
  /** True on iOS Safari outside standalone mode, where Web Push requires Home Screen install. */
  readonly iosInstallHint: boolean;
}

let pushSubscribed = false;
let busy = false;
let errorText = "";
let cachedSnapshot: IssueNotificationState | undefined;

function emit(): void {
  cachedSnapshot = undefined;
  for (const listener of listeners) listener();
}

function isNotificationSupported(): boolean {
  return typeof window !== "undefined" && "Notification" in window;
}

function isPushSupported(): boolean {
  return (
    isNotificationSupported() &&
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window
  );
}

function isIosStandaloneNeeded(): boolean {
  if (typeof navigator === "undefined" || typeof window === "undefined") return false;
  const ios = /iP(?:hone|ad|od)/u.test(navigator.userAgent);
  const standalone =
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return ios && !standalone && !isPushSupported();
}

function storedMuted(): boolean {
  try {
    return window.localStorage.getItem(storageKey) === "off";
  } catch {
    return false;
  }
}

function setStoredMuted(muted: boolean): void {
  try {
    if (muted) window.localStorage.setItem(storageKey, "off");
    else window.localStorage.removeItem(storageKey);
  } catch {
    // Preference stays for this tab only when storage is unavailable.
  }
}

function readPermission(): NotificationPermission | "unsupported" {
  if (!isNotificationSupported()) return "unsupported";
  return window.Notification.permission;
}

export function getIssueNotificationState(): IssueNotificationState {
  const supported = isNotificationSupported();
  const pushSupported = isPushSupported();
  const permission = readPermission();
  const muted = storedMuted();
  const active = permission === "granted" && !muted;
  let status: NotificationStatus;
  if (!supported) status = "unsupported";
  else if (permission === "denied") status = "denied";
  else if (permission === "default") status = "default";
  else status = muted ? "muted" : "on";
  const iosInstallHint = isIosStandaloneNeeded();

  if (
    cachedSnapshot &&
    cachedSnapshot.supported === supported &&
    cachedSnapshot.pushSupported === pushSupported &&
    cachedSnapshot.permission === permission &&
    cachedSnapshot.active === active &&
    cachedSnapshot.pushSubscribed === pushSubscribed &&
    cachedSnapshot.status === status &&
    cachedSnapshot.busy === busy &&
    cachedSnapshot.error === errorText &&
    cachedSnapshot.iosInstallHint === iosInstallHint
  ) {
    return cachedSnapshot;
  }
  cachedSnapshot = {
    supported,
    pushSupported,
    permission,
    active,
    pushSubscribed,
    status,
    busy,
    error: errorText,
    iosInstallHint,
  };
  return cachedSnapshot;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === storageKey) emit();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

function base64UrlToUint8Array(value: string): Uint8Array<ArrayBuffer> {
  const padded =
    value.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

function extractSubscriptionKeys(
  subscription: PushSubscription,
): { endpoint: string; p256dh: string; auth: string } | undefined {
  const p256dh = subscription.getKey("p256dh");
  const auth = subscription.getKey("auth");
  if (!p256dh || !auth) return undefined;
  return {
    endpoint: subscription.endpoint,
    p256dh: arrayBufferToBase64Url(p256dh),
    auth: arrayBufferToBase64Url(auth),
  };
}

/**
 * Registers `/sw.js`, ensures a PushSubscription exists for this browser, and
 * saves it on the server so notifications arrive even when the phone is locked.
 * Returns true if Web Push is active, false if only in-tab notifications apply.
 */
async function registerWebPush(): Promise<boolean> {
  if (!isPushSupported() || !backend.push) return false;
  try {
    const registration = await navigator.serviceWorker.register("/sw.js", {
      scope: "/",
    });
    await navigator.serviceWorker.ready;
    const vapidKey = await backend.push.publicKey();
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToUint8Array(vapidKey),
      });
    }
    const keys = extractSubscriptionKeys(subscription);
    if (!keys) return false;
    await backend.push.subscribe(keys);
    return true;
  } catch {
    // Environments without a push service (such as local HTTP or mocked tests)
    // still receive in-tab browser notifications while the page is open.
    return false;
  }
}

async function unregisterWebPush(): Promise<void> {
  if (!isPushSupported()) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration("/");
    const subscription = await registration?.pushManager.getSubscription();
    if (!subscription) return;
    await backend.push?.unsubscribe(subscription.endpoint).catch(() => undefined);
    await subscription.unsubscribe().catch(() => undefined);
  } catch {
    // Best-effort cleanup.
  }
}

/** Request browser permission (if needed) and turn on new-issue notifications. */
export async function enableIssueNotifications(): Promise<void> {
  if (!isNotificationSupported() || busy) return;
  busy = true;
  errorText = "";
  emit();
  try {
    let permission = window.Notification.permission;
    if (permission === "default") {
      permission = await window.Notification.requestPermission();
    }
    if (permission === "granted") {
      setStoredMuted(false);
      pushSubscribed = await registerWebPush();
    }
  } catch {
    errorText = "Could not enable browser notifications.";
  } finally {
    busy = false;
    emit();
  }
}

/** Mute new-issue notifications on this browser and remove its push subscription. */
export async function disableIssueNotifications(): Promise<void> {
  if (busy) return;
  busy = true;
  errorText = "";
  setStoredMuted(true);
  pushSubscribed = false;
  emit();
  try {
    await unregisterWebPush();
  } finally {
    busy = false;
    emit();
  }
}

/** Ensure the server has this browser's push subscription when already enabled. */
export async function syncIssuePushSubscription(): Promise<void> {
  const state = getIssueNotificationState();
  if (!state.active || !state.pushSupported || !backend.push) return;
  const ok = await registerWebPush();
  if (ok !== pushSubscribed) {
    pushSubscribed = ok;
    emit();
  }
}

/** Remove this browser's server push subscription on sign-out so alerts do not leak. */
export async function clearIssuePushOnSignOut(): Promise<void> {
  pushSubscribed = false;
  emit();
  await unregisterWebPush();
}

/** React hook for reading and toggling browser notifications. */
export function useIssueNotifications() {
  const state = useSyncExternalStore(subscribe, getIssueNotificationState);
  return {
    ...state,
    enable: enableIssueNotifications,
    disable: disableIssueNotifications,
  };
}

/** True when this member can currently claim tickets in the contest. */
export function canClaimIssues(
  state: Pick<Snapshot, "membership" | "event"> | undefined,
): boolean {
  if (!state?.membership || state.event?.archived) return false;
  return can(seatOf(state.membership), "claim");
}

/**
 * True when the tab should refresh on live hints even while hidden so in-tab
 * fallback notifications can fire. When Web Push is subscribed, the server
 * pushes directly to the Service Worker, so hidden tabs need no extra reads.
 */
export function shouldRefreshInBackgroundForAlerts(
  state: Pick<Snapshot, "membership" | "event"> | undefined,
): boolean {
  if (!canClaimIssues(state)) return false;
  const status = getIssueNotificationState();
  return status.active && !status.pushSubscribed;
}

/**
 * Issues that are new since `previous` and that `member` can claim, excluding
 * issues that `member` submitted themselves.
 */
export function newClaimableIssues(
  previous: readonly Issue[],
  next: readonly Issue[],
  member: Membership,
  archived: boolean,
): Issue[] {
  if (archived || !can(seatOf(member), "claim")) return [];
  const seen = new Set(previous.map((issue) => issue.id));
  return next.filter(
    (issue) =>
      !seen.has(issue.id) &&
      issue.status === "open" &&
      issue.reporter !== member.user_id,
  );
}

function truncateText(text: string, maxLength: number): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 1).trimEnd()}…`;
}

export function formatIssueNotification(
  issue: Issue,
  teams: readonly Team[],
): { title: string; body: string; tag: string } {
  const team = teams.find((item) => item.id === issue.team_id);
  const title = team
    ? `New issue ISS-${issue.number} · ${team.name}`
    : `New issue ISS-${issue.number}`;
  const place = team?.location.trim();
  const detail = truncateText(issue.description, 140);
  const prefix = place ? `${place} · ${issue.category}` : issue.category;
  return {
    title,
    body: `${prefix}: ${detail}`,
    tag: `minsky-issue-${issue.id}`,
  };
}

/** Show browser notifications for newly raised claimable issues. */
export function showBrowserIssueNotifications(
  issues: readonly Issue[],
  teams: readonly Team[],
  onOpen: (issueId: string) => void,
): void {
  if (!isNotificationSupported() || window.Notification.permission !== "granted") return;
  if (issues.length === 0) return;
  if (issues.length > 3) {
    const numbers = issues
      .slice(0, 3)
      .map((issue) => `ISS-${issue.number}`)
      .join(", ");
    const notification = new window.Notification(`${issues.length} new issues`, {
      body: `${numbers} and ${issues.length - 3} more waiting to be claimed.`,
      tag: "minsky-new-issues-batch",
      icon: "/favicon.svg",
    });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
    return;
  }
  for (const issue of issues) {
    const { title, body, tag } = formatIssueNotification(issue, teams);
    const notification = new window.Notification(title, {
      body,
      tag,
      icon: "/favicon.svg",
    });
    notification.onclick = () => {
      window.focus();
      onOpen(issue.id);
      notification.close();
    };
  }
}

/** Reset module state for unit tests. */
export function resetIssueNotificationsForTests(): void {
  pushSubscribed = false;
  busy = false;
  errorText = "";
  cachedSnapshot = undefined;
}
