import type { Caller } from '../../authentication';
import type { D1Connection } from '../d1/connection';
import { contestClaimersSql } from './authority';
import { logEvent } from './log';
import {
  decryptVapidPrivateKey,
  encryptVapidPrivateKey,
  fromBase64Url,
  generateVapidKeyPair,
  sendWebPush,
  type VapidKeyPair,
} from './webPush';

export interface PushSubscriptionInput {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

export interface PushDeliverySummary {
  readonly sent: number;
  readonly failed: number;
  readonly removed: number;
}

interface VapidRow {
  readonly public_key: string;
  readonly encrypted_private_key: string;
}

interface SubscriptionRow {
  readonly id: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

interface IssuePushRow {
  readonly id: string;
  readonly number: number;
  readonly category: string;
  readonly description: string;
  readonly status: string;
  readonly team_name: string;
  readonly team_location: string;
  readonly event_archived: number;
}

export class PushValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PushValidationError';
  }
}

function validateEndpoint(endpoint: string): string {
  if (endpoint.length === 0 || endpoint.length > 2048) {
    throw new PushValidationError('Invalid push endpoint.');
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new PushValidationError('Invalid push endpoint.');
  }
  if (parsed.protocol !== 'https:') {
    throw new PushValidationError('Push endpoints must use HTTPS.');
  }
  return parsed.href;
}

function validateSubscriptionKeys(input: PushSubscriptionInput): PushSubscriptionInput {
  const endpoint = validateEndpoint(input.endpoint);
  let p256dhBytes: Uint8Array;
  let authBytes: Uint8Array;
  try {
    p256dhBytes = fromBase64Url(input.p256dh);
    authBytes = fromBase64Url(input.auth);
  } catch {
    throw new PushValidationError('Invalid push subscription keys.');
  }
  if (p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04 || authBytes.length !== 16) {
    throw new PushValidationError('Invalid push subscription keys.');
  }
  return { endpoint, p256dh: input.p256dh, auth: input.auth };
}

function truncateText(text: string, maxLength: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 1).trimEnd()}…`;
}

/** Format the notification payload for a newly raised issue. */
export function newIssuePushPayload(
  sessionId: string,
  issue: Pick<IssuePushRow, 'id' | 'number' | 'category' | 'description' | 'team_name' | 'team_location'>,
) {
  const place = issue.team_location.trim();
  const detail = truncateText(issue.description, 140);
  const prefix = place ? `${place} · ${issue.category}` : issue.category;
  return {
    title: `New issue ISS-${issue.number} · ${issue.team_name}`,
    body: `${prefix}: ${detail}`,
    tag: `minsky-issue-${issue.id}`,
    issueId: issue.id,
    sessionId,
    url: `/issues?contest=${encodeURIComponent(sessionId)}&issue=${encodeURIComponent(issue.id)}`,
  };
}

/**
 * Manages the site's VAPID key pair, per-account Web Push subscriptions, and
 * push delivery to staff members who can claim new issues.
 */
export class D1PushService {
  private vapidCache?: VapidKeyPair;

  constructor(
    private readonly db: D1Connection,
    private readonly secret: string,
    private readonly subject: string,
    private readonly options: { readonly fetch?: typeof fetch } = {},
  ) {}

  private async getOrCreateVapid(): Promise<VapidKeyPair> {
    if (this.vapidCache) return this.vapidCache;
    const existing = await this.db
      .prepare('SELECT public_key, encrypted_private_key FROM push_vapid_keys WHERE id = 1')
      .first<VapidRow>();
    if (existing) {
      const privateJwk = await decryptVapidPrivateKey(existing.encrypted_private_key, this.secret);
      this.vapidCache = { publicKey: existing.public_key, privateJwk };
      return this.vapidCache;
    }
    const fresh = await generateVapidKeyPair();
    const encrypted = await encryptVapidPrivateKey(fresh.privateJwk, this.secret);
    await this.db
      .prepare('INSERT OR IGNORE INTO push_vapid_keys (id, public_key, encrypted_private_key) VALUES (1, ?, ?)')
      .bind(fresh.publicKey, encrypted)
      .run();
    const stored = await this.db
      .prepare('SELECT public_key, encrypted_private_key FROM push_vapid_keys WHERE id = 1')
      .first<VapidRow>();
    if (!stored) throw new Error('VAPID key could not be stored.');
    const privateJwk = await decryptVapidPrivateKey(stored.encrypted_private_key, this.secret);
    this.vapidCache = { publicKey: stored.public_key, privateJwk };
    return this.vapidCache;
  }

  /** Return the site's VAPID public key (base64url) for PushManager.subscribe. */
  async publicKey(): Promise<{ readonly publicKey: string }> {
    const vapid = await this.getOrCreateVapid();
    return { publicKey: vapid.publicKey };
  }

  /** Register or update a Web Push subscription for the signed-in account. */
  async subscribe(caller: Caller, input: PushSubscriptionInput): Promise<void> {
    const valid = validateSubscriptionKeys(input);
    await this.db
      .prepare(
        `INSERT INTO push_subscriptions (id, account_id, endpoint, p256dh, auth, updated_at)
         VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT(endpoint) DO UPDATE SET
           account_id = excluded.account_id,
           p256dh = excluded.p256dh,
           auth = excluded.auth,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      )
      .bind(crypto.randomUUID(), caller.accountId, valid.endpoint, valid.p256dh, valid.auth)
      .run();
  }

  /** Remove one Web Push subscription belonging to the signed-in account. */
  async unsubscribe(caller: Caller, endpoint: string): Promise<void> {
    const validEndpoint = validateEndpoint(endpoint);
    await this.db
      .prepare('DELETE FROM push_subscriptions WHERE account_id = ? AND endpoint = ?')
      .bind(caller.accountId, validEndpoint)
      .run();
  }

  /**
   * Send a Web Push notification for a newly raised issue to every subscribed
   * staff member who can claim tickets in this contest (volunteers and
   * specialists), excluding the person who submitted it.
   */
  async notifyNewIssue(
    sessionId: string,
    issueId: string,
    reporterAccountId: string,
  ): Promise<PushDeliverySummary> {
    const issue = await this.db
      .prepare(
        `SELECT i.id, i.number, i.category, i.description, i.status,
                t.name AS team_name, t.location AS team_location,
                e.archived AS event_archived
         FROM issues i
         JOIN teams t ON t.id = i.team_id
         JOIN sessions s ON s.id = i.session_id
         JOIN events e ON e.id = s.event_id
         WHERE i.id = ? AND i.session_id = ?`,
      )
      .bind(issueId, sessionId)
      .first<IssuePushRow>();
    if (!issue || issue.event_archived === 1 || issue.status !== 'open') {
      return { sent: 0, failed: 0, removed: 0 };
    }

    const { results: subscriptions } = await this.db
      .prepare(
        `SELECT ps.id, ps.endpoint, ps.p256dh, ps.auth
         FROM push_subscriptions ps
         JOIN (${contestClaimersSql}) claimers ON claimers.account_id = ps.account_id
         WHERE ps.account_id <> ?`,
      )
      .bind(sessionId, reporterAccountId)
      .all<SubscriptionRow>();

    if (subscriptions.length === 0) {
      return { sent: 0, failed: 0, removed: 0 };
    }

    const vapid = await this.getOrCreateVapid();
    const payload = newIssuePushPayload(sessionId, issue);
    const expiredIds: string[] = [];
    let sent = 0;
    let failed = 0;

    const outcomes = await Promise.allSettled(
      subscriptions.map(async (sub) => {
        const result = await sendWebPush({
          subscription: sub,
          payload,
          vapid,
          subject: this.subject,
          ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
        });
        return { id: sub.id, result };
      }),
    );

    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        failed++;
        logEvent('error', 'push.delivery_failed', { task: 'push', error: outcome.reason });
        continue;
      }
      const { id, result } = outcome.value;
      if (result.status >= 200 && result.status < 300) {
        sent++;
      } else if (result.gone) {
        expiredIds.push(id);
      } else {
        failed++;
        logEvent('error', 'push.delivery_rejected', { task: 'push', status: result.status });
      }
    }

    if (expiredIds.length > 0) {
      await this.db
        .prepare('DELETE FROM push_subscriptions WHERE id IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify(expiredIds))
        .run();
    }

    return { sent, failed, removed: expiredIds.length };
  }
}
