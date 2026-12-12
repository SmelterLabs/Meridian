import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getCachedLaunchRoster,
  policyPrimaryFor,
  publishLaunchRoster,
  resetLaunchRosterForTesting,
  subscribeLaunchRoster,
} from "./launchRoster";

const profile = { id: "claude-default", label: "Claude", harness: "claude", model: "opus" };
const work = { id: "acct-work", provider: "claude", label: "Work" };
const policy = {
  enabled: true,
  policies: [{ provider: "claude", primary: "acct-work", fallbackOrder: [], automaticFallback: false }],
};

afterEach(() => resetLaunchRosterForTesting());

describe("launch roster", () => {
  it("notifies subscribers on a change and keeps the same snapshot for an identical publish", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeLaunchRoster(listener);

    publishLaunchRoster({ profiles: [profile], accounts: [work], accountPolicy: policy });
    expect(listener).toHaveBeenCalledTimes(1);
    const first = getCachedLaunchRoster();
    expect(first.profiles).toEqual([profile]);
    expect(first.accounts).toEqual([work]);

    publishLaunchRoster({ profiles: [{ ...profile }], accounts: [{ ...work }], accountPolicy: { ...policy } });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getCachedLaunchRoster()).toBe(first);

    unsubscribe();
    publishLaunchRoster({ profiles: [], accounts: [work], accountPolicy: policy });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getCachedLaunchRoster().profiles).toEqual([]);
  });

  it("keeps the last accounts and policy when a publish omits them, and clears accounts on an empty list", () => {
    publishLaunchRoster({ profiles: [profile], accounts: [work], accountPolicy: policy });

    publishLaunchRoster({ profiles: [profile] });
    expect(getCachedLaunchRoster().accounts).toEqual([work]);
    expect(getCachedLaunchRoster().accountPolicy).toEqual(policy);

    publishLaunchRoster({ profiles: [profile], accounts: [] });
    expect(getCachedLaunchRoster().accounts).toEqual([]);
  });

  it("reads the provider's primary account from the cached policy", () => {
    expect(policyPrimaryFor("claude")).toBeNull();
    publishLaunchRoster({ profiles: [], accounts: [work], accountPolicy: policy });
    expect(policyPrimaryFor("claude")).toBe("acct-work");
    expect(policyPrimaryFor("grok")).toBeNull();
  });
});
