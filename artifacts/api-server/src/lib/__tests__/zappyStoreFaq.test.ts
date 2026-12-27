import { describe,expect,it } from "vitest";
import { formatCashDiscountFaq,formatStoreHoursFaq } from "../zappyStoreFaq";
import { type PickupScheduleInput } from "../pickupScheduling";
const schedule:PickupScheduleInput={timeZone:"America/Los_Angeles",weeklyHours:Array.from({length:7},(_,dayOfWeek)=>({dayOfWeek,intervals:[{open:"14:00",close:"02:00"}]})),exceptions:[],slotMinutes:15,maxAdvanceDays:7,version:1};
const context={schedules:[schedule],closures:[],activeRepresentative:true};
describe("owner-approved storefront FAQ checks actual current settings",()=>{
  it("uses Pacific time across midnight and exact shift boundaries",()=>{
    expect(formatStoreHoursFaq(context,new Date("2026-12-28T09:59:00Z"))).toContain("open now"); // 1:59 AM PST
    expect(formatStoreHoursFaq(context,new Date("2026-12-28T10:00:00Z"))).toContain("closed right now");
    expect(formatStoreHoursFaq(context,new Date("2026-12-28T21:59:00Z"))).toContain("closed right now");
    expect(formatStoreHoursFaq(context,new Date("2026-12-28T22:00:00Z"))).toContain("open now"); // 2 PM PST
    expect(formatStoreHoursFaq(context,new Date("2026-07-08T08:59:00Z"))).toContain("open now"); // 1:59 AM PDT
    expect(formatStoreHoursFaq(context,new Date("2026-07-08T09:00:00Z"))).toContain("closed right now");
    expect(formatStoreHoursFaq(context,new Date("2026-11-01T08:30:00Z"))).toContain("open now"); // first DST 1:30
    expect(formatStoreHoursFaq(context,new Date("2026-11-01T09:30:00Z"))).toContain("open now"); // second DST 1:30
    expect(formatStoreHoursFaq(context,new Date("2026-12-28T09:59:00Z"))).toContain("2 PM to 2 AM Pacific Time");
    // Spring-forward closes at a non-existent wall-clock time. The shared
    // schedule engine fails closed; the FAQ must not promise availability.
    expect(formatStoreHoursFaq(context,new Date("2026-03-08T09:30:00Z"))).toContain("can't confirm current availability");
    expect(formatStoreHoursFaq(context,new Date("2026-03-08T10:00:00Z"))).toContain("closed right now");
  });
  it("honors closure, unavailable shift, missing or conflicting schedule over owner defaults",()=>{
    const now=new Date("2026-12-28T09:59Z");
    const closure={startsAt:"2026-12-28T08:00Z",endsAt:"2026-12-28T12:00Z",message:"Private fixture"};
    const closed=formatStoreHoursFaq({...context,closures:[closure]},now);
    expect(closed).toContain("temporarily closed");
    expect(closed).not.toContain("Private fixture");
    expect(closed).not.toContain("2 PM");
    expect(formatStoreHoursFaq({...context,activeRepresentative:false},now)).not.toContain("open now");
    expect(formatStoreHoursFaq({...context,schedules:[null]},now)).toContain("can't confirm");
    const conflicting={...schedule,weeklyHours:[{dayOfWeek:0,intervals:[{open:"10:00",close:"12:00"}]}]};
    expect(formatStoreHoursFaq({...context,schedules:[conflicting]},now)).not.toContain("2 PM");
    expect(formatStoreHoursFaq(null,now)).not.toContain("open now");
  });
  it("reflects actual discounts while retaining server taxes and fees",()=>{
    for(const settings of [null,{enabled:false,type:"percentage",value:5},{enabled:true,type:"fixed",value:3},{enabled:true,type:"percentage",value:10}]){
      const answer=formatCashDiscountFaq(settings);
      expect(answer).toContain("does not eliminate sales tax");
      expect(answer).toContain("server-calculated checkout total");
    }
    expect(formatCashDiscountFaq({enabled:true,type:"fixed",value:3})).toContain("$3.00 off");
    expect(formatCashDiscountFaq({enabled:true,type:"percentage",value:10})).toContain("10% off merchandise");
    expect(formatCashDiscountFaq(null)).toContain("can't confirm");
  });
});
