import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../../authentication';
import type { D1Connection } from '../d1/connection';
import { D1Fixture, applyMigrations } from '../d1/testFixture';
import { D1PushService, PushValidationError } from './push';
import { openStoreDatabase } from './tooling/store-database.mjs';
import { toBase64Url } from './webPush';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const configPath = 'src/server/adapters/cloudflare/deploy/connector-store-ci.wrangler.jsonc';

async function fakeSubscription(endpoint: string) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const p256dh = toBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const auth = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  return { endpoint, p256dh, auth };
}

describe('D1PushService', () => {
  let db: D1Connection;
  let dispose: () => Promise<void>;
  let fixture: D1Fixture;
  let adminOnly: Caller;
  let juryOnly: Caller;

  beforeAll(async () => {
    const opened = await openStoreDatabase({ configPath, remoteBindings: false });
    db = opened.db;
    dispose = opened.dispose;
    await applyMigrations(db);
  });

  afterAll(async () => {
    await dispose();
  });

  beforeEach(async () => {
    fixture = new D1Fixture(db, configPath);
    await fixture.create();
    adminOnly = { accountId: randomUUID(), loginId: randomUUID() };
    juryOnly = { accountId: randomUUID(), loginId: randomUUID() };
    await db.batch([
      fixture.statement('INSERT INTO accounts (id, event_id, name, username) VALUES (?, ?, ?, ?)',
        adminOnly.accountId, fixture.eventId, 'Admin Only', `admin-${adminOnly.accountId.slice(0, 8)}`),
      fixture.statement('INSERT INTO accounts (id, event_id, name, username) VALUES (?, ?, ?, ?)',
        juryOnly.accountId, fixture.eventId, 'Jury Only', `jury-${juryOnly.accountId.slice(0, 8)}`),
      fixture.statement('INSERT INTO memberships (session_id, account_id, team_id, is_admin) VALUES (?, ?, NULL, 1)',
        fixture.sessionId, adminOnly.accountId),
      fixture.statement('INSERT INTO memberships (session_id, account_id, team_id, is_admin) VALUES (?, ?, NULL, 0)',
        fixture.sessionId, juryOnly.accountId),
      fixture.statement("INSERT INTO membership_roles (session_id, account_id, role) VALUES (?, ?, 'jury')",
        fixture.sessionId, juryOnly.accountId),
    ]);
  });

  afterEach(async () => {
    await db.prepare('DELETE FROM push_subscriptions WHERE account_id IN (?, ?, ?, ?, ?)')
      .bind(fixture.staff.accountId, fixture.specialist.accountId, fixture.contestant.accountId, adminOnly.accountId, juryOnly.accountId)
      .run();
    await db.prepare('DELETE FROM memberships WHERE session_id = ? AND account_id IN (?, ?)')
      .bind(fixture.sessionId, adminOnly.accountId, juryOnly.accountId)
      .run();
    await fixture.cleanup();
  });

  it('persists one VAPID public key and validates subscriptions', async () => {
    const push = new D1PushService(db, 'test-push-secret', 'https://minsky.example.com');
    const first = await push.publicKey();
    const second = await new D1PushService(db, 'test-push-secret', 'https://minsky.example.com').publicKey();
    expect(second.publicKey).toBe(first.publicKey);

    await expect(
      push.subscribe(fixture.staff, { endpoint: 'http://insecure.example/sub', p256dh: 'bad', auth: 'bad' }),
    ).rejects.toThrow(PushValidationError);
  });

  it('notifies only volunteers and specialists (excluding reporter) and removes 410 subscriptions', async () => {
    const delivered: string[] = [];
    const push = new D1PushService(db, 'test-push-secret', 'https://minsky.example.com', {
      fetch: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        delivered.push(url);
        return new Response(null, { status: url.includes('expired') ? 410 : 201 });
      },
    });

    const volunteerSub = await fakeSubscription(`https://push.example.com/volunteer-${randomUUID()}`);
    const specialistExpiredSub = await fakeSubscription(`https://push.example.com/expired-${randomUUID()}`);
    const contestantSub = await fakeSubscription(`https://push.example.com/contestant-${randomUUID()}`);
    const adminSub = await fakeSubscription(`https://push.example.com/admin-${randomUUID()}`);
    const jurySub = await fakeSubscription(`https://push.example.com/jury-${randomUUID()}`);

    await push.subscribe(fixture.staff, volunteerSub);
    await push.subscribe(fixture.specialist, specialistExpiredSub);
    await push.subscribe(fixture.contestant, contestantSub);
    await push.subscribe(adminOnly, adminSub);
    await push.subscribe(juryOnly, jurySub);

    const summary = await push.notifyNewIssue(fixture.sessionId, fixture.issueId, fixture.contestant.accountId);
    expect(summary).toEqual({ sent: 1, failed: 0, removed: 1 });
    expect(delivered.sort()).toEqual([specialistExpiredSub.endpoint, volunteerSub.endpoint].sort());

    // The 410 subscription was removed, while the active volunteer subscription remains.
    const remaining = await fixture.rows(
      'SELECT endpoint FROM push_subscriptions WHERE account_id IN (?, ?)',
      fixture.staff.accountId,
      fixture.specialist.accountId,
    );
    expect(remaining).toEqual([{ endpoint: volunteerSub.endpoint }]);

    // If the volunteer themselves reports an issue, they are excluded from push.
    delivered.length = 0;
    const selfSummary = await push.notifyNewIssue(fixture.sessionId, fixture.issueId, fixture.staff.accountId);
    expect(selfSummary).toEqual({ sent: 0, failed: 0, removed: 0 });
    expect(delivered).toEqual([]);

    // Unsubscribing stops further deliveries.
    await push.unsubscribe(fixture.staff, volunteerSub.endpoint);
    const afterUnsub = await push.notifyNewIssue(fixture.sessionId, fixture.issueId, fixture.contestant.accountId);
    expect(afterUnsub).toEqual({ sent: 0, failed: 0, removed: 0 });
  });
});
