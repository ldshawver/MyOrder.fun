import { describe,expect,it } from "vitest";
import { planAccountAdjustment } from "../customerCredit";

describe("customer amounts owed",()=>{
 it("records a negative balance without making prepaid funds negative",()=>{
  expect(planAccountAdjustment({balance:"0.00",reservedBalance:"0.00"},-21206)).toEqual({balance:"0.00",amountOwed:"212.06"});
 });
 it("uses unreserved credit before recording debt and protects committed credit",()=>{
  expect(planAccountAdjustment({balance:"25.00",reservedBalance:"10.00"},-4000)).toEqual({balance:"10.00",amountOwed:"25.00"});
 });
 it("keeps partial repayment blocked until the last cent is cleared",()=>{
  expect(planAccountAdjustment({balance:"0.00",reservedBalance:"0.00",amountOwed:"212.06"},5000)).toEqual({balance:"0.00",amountOwed:"162.06"});
  expect(planAccountAdjustment({balance:"0.00",reservedBalance:"0.00",amountOwed:"162.06"},16205)).toEqual({balance:"0.00",amountOwed:"0.01"});
  expect(planAccountAdjustment({balance:"0.00",reservedBalance:"0.00",amountOwed:"0.01"},1)).toEqual({balance:"0.00",amountOwed:"0.00"});
 });
 it("turns only excess repayment into available prepaid credit",()=>{
  expect(planAccountAdjustment({balance:"0.00",reservedBalance:"0.00",amountOwed:"212.06"},25000)).toEqual({balance:"37.94",amountOwed:"0.00"});
 });
 it.each([0,NaN,Infinity,0.1,Number.MAX_SAFE_INTEGER])("rejects invalid adjustment %s",value=>{
  expect(()=>planAccountAdjustment({balance:"0.00",reservedBalance:"0.00"},value)).toThrow();
 });
});
