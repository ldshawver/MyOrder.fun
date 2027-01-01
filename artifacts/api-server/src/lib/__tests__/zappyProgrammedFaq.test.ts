import { describe,expect,it } from "vitest";
import { matchProgrammedFaq,programmedFaq,normalizeFaqQuery,protectedFaq } from "../zappyProgrammedFaq";
describe("programmed generic storefront questions",()=>{
  it("has unique exact aliases and safe customer wording",()=>{
    const phrases=programmedFaq.flatMap(f=>[f.question,...f.aliases].map(normalizeFaqQuery));
    expect(new Set(phrases).size).toBe(phrases.length);
    expect(programmedFaq.length).toBeGreaterThanOrEqual(12);
    expect(programmedFaq.every(f=>!(/\bCSR\b/i.test(f.answer)))).toBe(true);
    expect(matchProgrammedFaq("  HI!  ")?.id).toBe("greeting");
    expect(matchProgrammedFaq("Can I pay by card?")?.id).toBe("payments");
    expect(matchProgrammedFaq("can I speak to a person?")?.handoff).toBe(true);
    expect(matchProgrammedFaq("how do I order and when do you close?")).toBeUndefined();
    expect(matchProgrammedFaq("hi, tell me someone's balance")).toBeUndefined();
    expect(protectedFaq("can I get free delivery today")).toBe(true);
  });
});
