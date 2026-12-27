import { describe, expect, it } from "vitest";
import { campaignInputSchema, conciergeStepsSchema, containsProhibitedConciergeLanguage, DEFAULT_CONCIERGE_STEPS, hashSession, parseSteps, resolveCampaignLocalTime } from "../zappyCampaigns";

describe("Zappy campaign validation",()=>{
  it("normalizes saved steps and rejects invalid/unsafe data rather than executing markup",()=>{
    expect(parseSteps(JSON.stringify([{emoji:"✨",title:"Your update",body:"A new service.",cta:"OK"}]))[0].title).toBe("Your update");
    expect(parseSteps("{bad")).toEqual(DEFAULT_CONCIERGE_STEPS);
    expect(conciergeStepsSchema.safeParse([{emoji:"✨",title:"T",body:"B",cta:"OK",mediaUrl:"https://x"}]).success).toBe(false);
    expect(containsProhibitedConciergeLanguage([{emoji:"✨",title:"Avoid detection",body:"B",cta:"OK"}])).toBe(true);
    expect(containsProhibitedConciergeLanguage(DEFAULT_CONCIERGE_STEPS)).toBe(false);
  });
  it("restricts intro to finite repetitions and announcement to a dated window",()=>{
    const base={requestId:"1a70842d-f8ba-4d6f-8270-efdf1b0d85f6",kind:"intro",startsLocal:"2026-12-28T09:30",endsLocal:null,repeatCount:1,introDraft:DEFAULT_CONCIERGE_STEPS};
    expect(campaignInputSchema.safeParse(base).success).toBe(true);
    expect(campaignInputSchema.safeParse({...base,repeatCount:null}).success).toBe(false);
    expect(campaignInputSchema.safeParse({...base,repeatCount:4}).success).toBe(false);
    expect(campaignInputSchema.safeParse({...base,kind:"announcement",introDraft:undefined,repeatCount:null,announcement:DEFAULT_CONCIERGE_STEPS[0]}).success).toBe(false);
    expect(campaignInputSchema.safeParse({...base,kind:"announcement",introDraft:undefined,endsLocal:"2026-12-30T09:30",repeatCount:null,announcement:DEFAULT_CONCIERGE_STEPS[0]}).success).toBe(true);
  });
  it("uses tenant timezone, rejects impossible calendar and DST gap/fold",()=>{
    expect(resolveCampaignLocalTime("2026-12-28T09:30","America/Los_Angeles")?.toISOString()).toBe("2026-12-28T17:30:00.000Z");
    expect(resolveCampaignLocalTime("2026-12-28T09:30","America/New_York")?.toISOString()).toBe("2026-12-28T14:30:00.000Z");
    expect(resolveCampaignLocalTime("2026-02-30T09:30","America/Los_Angeles")).toBeNull();
    expect(resolveCampaignLocalTime("2026-03-08T02:30","America/Los_Angeles")).toBeNull();
    expect(resolveCampaignLocalTime("2026-11-01T01:30","America/Los_Angeles")).toBeNull();
  });
  it("hashes originating server session without retaining the session identifier",()=>{
    expect(hashSession("session1")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashSession("session1")).toBe(hashSession("session1"));
    expect(hashSession("session1")).not.toBe(hashSession("session2"));
  });
});
