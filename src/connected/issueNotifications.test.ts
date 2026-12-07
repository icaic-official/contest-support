import { describe, expect, it, vi } from "vitest";

vi.mock("@/backend", () => ({ backend: {} }));

import {
  canClaimIssues,
  formatIssueNotification,
  newClaimableIssues,
} from "./issueNotifications";
import type { Issue, Membership, Team } from "./model";

const sessionId = "11111111-1111-4111-8111-111111111111";
const teamId = "22222222-2222-4222-8222-222222222222";
const contestantId = "33333333-3333-4333-8333-333333333333";
const volunteerId = "44444444-4444-4444-8444-444444444444";

function member(overrides: Partial<Membership> = {}): Membership {
  return {
    session_id: sessionId,
    user_id: volunteerId,
    team_id: null,
    roles: ["volunteer"],
    is_admin: false,
    ...overrides,
  };
}

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "55555555-5555-4555-8555-555555555555",
    number: 7,
    session_id: sessionId,
    team_id: teamId,
    reporter: contestantId,
    reporter_name: "Team Alpha",
    category: "Hardware",
    description: "Keyboard stopped responding during contest.",
    status: "open",
    created_at: "2026-12-07T03:00:00.000Z",
    first_assigned_at: null,
    owner: null,
    owner_name: null,
    resolved_at: null,
    revision: 1,
    ...overrides,
  };
}

describe("canClaimIssues", () => {
  it("returns true for volunteers and specialists on an active event", () => {
    expect(canClaimIssues({ membership: member({ roles: ["volunteer"] }), event: { id: sessionId, name: "E", archived: false } })).toBe(true);
    expect(canClaimIssues({ membership: member({ roles: ["specialist"] }), event: { id: sessionId, name: "E", archived: false } })).toBe(true);
    expect(canClaimIssues({ membership: member({ roles: ["volunteer"], is_admin: true }), event: { id: sessionId, name: "E", archived: false } })).toBe(true);
  });

  it("returns false for contestants, admin-only, jury-only, and archived events", () => {
    expect(canClaimIssues({ membership: member({ team_id: teamId, roles: [] }), event: { id: sessionId, name: "E", archived: false } })).toBe(false);
    expect(canClaimIssues({ membership: member({ roles: [], is_admin: true }), event: { id: sessionId, name: "E", archived: false } })).toBe(false);
    expect(canClaimIssues({ membership: member({ roles: ["jury"] }), event: { id: sessionId, name: "E", archived: false } })).toBe(false);
    expect(canClaimIssues({ membership: member({ roles: ["volunteer"] }), event: { id: sessionId, name: "E", archived: true } })).toBe(false);
  });
});

describe("newClaimableIssues", () => {
  it("returns only newly raised open issues not reported by the viewer", () => {
    const existing = issue({ id: "66666666-6666-4666-8666-666666666666", number: 1 });
    const raised = issue({ id: "77777777-7777-4777-8777-777777777777", number: 2 });
    const selfRaised = issue({ id: "88888888-8888-4888-8888-888888888888", number: 3, reporter: volunteerId });
    const alreadyClaimed = issue({ id: "99999999-9999-4999-8999-999999999999", number: 4, status: "claimed" });

    const found = newClaimableIssues(
      [existing],
      [existing, raised, selfRaised, alreadyClaimed],
      member(),
      false,
    );
    expect(found.map((item) => item.id)).toEqual([raised.id]);
  });

  it("returns nothing for non-claimers or archived events", () => {
    const raised = issue();
    expect(newClaimableIssues([], [raised], member({ roles: [], is_admin: true }), false)).toEqual([]);
    expect(newClaimableIssues([], [raised], member({ roles: ["jury"] }), false)).toEqual([]);
    expect(newClaimableIssues([], [raised], member({ roles: ["volunteer"] }), true)).toEqual([]);
  });
});

describe("formatIssueNotification", () => {
  it("includes issue number, team name, location, category, and description", () => {
    const teams: Team[] = [
      { id: teamId, session_id: sessionId, name: "Team Alpha", location: "Hall A · Table 12" },
    ];
    const formatted = formatIssueNotification(issue(), teams);
    expect(formatted).toEqual({
      title: "New issue ISS-7 · Team Alpha",
      body: "Hall A · Table 12 · Hardware: Keyboard stopped responding during contest.",
      tag: "minsky-issue-55555555-5555-4555-8555-555555555555",
    });
  });
});
