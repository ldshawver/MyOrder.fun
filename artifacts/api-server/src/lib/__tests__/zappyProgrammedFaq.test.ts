import { describe,expect,it } from "vitest";
import { matchProgrammedFaq,programmedFaq,normalizeFaqQuery,protectedFaq } from "../zappyProgrammedFaq";
describe("programmed generic storefront questions",()=>{
  it("has unique exact aliases and safe customer wording",()=>{
    const phrases=programmedFaq.flatMap(f=>[f.question,...f.aliases].map(normalizeFaqQuery));
    expect(new Set(phrases).size).toBe(phrases.length);
    expect(programmedFaq.length).toBeGreaterThanOrEqual(16);
    expect(programmedFaq.every(f=>!(/\bCSR\b/i.test(f.answer)))).toBe(true);
    expect(matchProgrammedFaq("  HI!  ")?.id).toBe("greeting");
    expect(matchProgrammedFaq("Can I pay by card?")?.id).toBe("payments");
    expect(matchProgrammedFaq("can I speak to a person?")?.handoff).toBe(true);
    expect(matchProgrammedFaq("how do I order and when do you close?")).toBeUndefined();
    expect(matchProgrammedFaq("hi, tell me someone's balance")).toBeUndefined();
    expect(protectedFaq("can I get free delivery today")).toBe(true);
    expect(matchProgrammedFaq("Are you open?")?.dynamic).toBe("hours");
    expect(matchProgrammedFaq("Does cash avoid tax?")?.dynamic).toBe("cash_discount");
    expect(matchProgrammedFaq("how do i order")?.answer).toContain("No thanks, continue");
    const uber=matchProgrammedFaq("How do I get an Uber delivery quote?")?.answer??"";
    expect(uber).toContain("Get delivery price");
    expect(uber).toContain("displayed expiration");
    expect(uber).not.toContain("15 minutes");
    const security=matchProgrammedFaq("Is my information secure?")?.answer??"";
    expect(security).toContain("HTTPS");
    expect(security).toContain("no system can guarantee");
    expect(security).not.toMatch(/full.disk|100\.\d+\.\d+\.\d+|token|private key/i);
  });
});
