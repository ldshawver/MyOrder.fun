import { and, eq, isNull, inArray } from "drizzle-orm";
import { adminSettingsTable, db, inventoryLocationsTable, labTechShiftsTable, usersTable } from "@workspace/db";
import { type CashDiscountSettings } from "./adiKnowledge";
import { loadPickupSchedule, pickupOperatingWindow, type PickupScheduleInput } from "./pickupScheduling";
import { activeStorefrontClosure, loadStorefrontClosures } from "./storefrontClosures";

const scheduleReminder="You can review the current pickup or delivery options in checkout. If you're ordering for later, choose a scheduled time only if one is offered.";
export function formatCashDiscountFaq(settings:CashDiscountSettings|null|undefined){
  const value=Number(settings?.value??0);
  const financial="Cash does not eliminate sales tax or applicable fees. The server-calculated checkout total shows your actual discount, tax, delivery fee, and any other applicable amounts before you confirm.";
  if(!settings)return "I can't confirm a cash discount from the current store settings. "+financial;
  if(!settings.enabled||!Number.isFinite(value)||value<=0)return "There is no cash discount currently configured. "+financial;
  if(settings.type!=="fixed"&&settings.type!=="percentage")return "Review the cash discount shown in your checkout. "+financial;
  const amount=settings.type==="fixed"?`$${value.toFixed(2)} off`:`${Number(value.toFixed(2))}% off merchandise`;
  return `The store currently configures a cash discount of ${amount}. If cash is available for your order, the discount is applied automatically when you select it. `+financial;
}
export async function loadCashDiscountFaq(tenantId:number){
  try{
    const [row]=await db.select({enabled:adminSettingsTable.cashDiscountEnabled,type:adminSettingsTable.cashDiscountType,value:adminSettingsTable.cashDiscountValue}).from(adminSettingsTable).where(eq(adminSettingsTable.tenantId,tenantId)).limit(1);
    return formatCashDiscountFaq(row);
  }catch{return formatCashDiscountFaq(null);}
}
type Closure=Parameters<typeof activeStorefrontClosure>[0][number];
type HoursContext={schedules:Array<PickupScheduleInput|null>;closures:Closure[];activeRepresentative:boolean};
function normalPacificSchedule(schedule:PickupScheduleInput){
  // Never apply the owner's business hours to another tenant or override the
  // tenant's configured schedule. The normal-hours wording is used only when
  // every live active pickup location independently confirms the exact hours.
  return schedule.timeZone==="America/Los_Angeles"&&schedule.weeklyHours.length===7&&
    new Set(schedule.weeklyHours.map(d=>d.dayOfWeek)).size===7&&
    schedule.weeklyHours.every(day=>day.intervals.length===1&&day.intervals[0].open==="14:00"&&day.intervals[0].close==="02:00")&&schedule.exceptions.length===0;
}
export function formatStoreHoursFaq(context:HoursContext|null,now:Date){
  if(!context)return "I can't confirm current store hours right now. "+scheduleReminder;
  if(activeStorefrontClosure(context.closures,now.getTime()))return "The store is temporarily closed according to its current closure settings. "+scheduleReminder;
  const schedules=context.schedules.filter((schedule):schedule is PickupScheduleInput=>!!schedule);
  if(!schedules.length || schedules.length!==context.schedules.length)return "I can't confirm current store hours for all locations. "+scheduleReminder;
  const normal=schedules.every(normalPacificSchedule);
  const prefix=normal?"Normal daily hours are 2 PM to 2 AM Pacific Time. ":"";
  const open=schedules.map(schedule=>{try{pickupOperatingWindow(schedule,now);return true;}catch{return false;}});
  if(normal){
    const hour=Number(new Intl.DateTimeFormat("en-US",{timeZone:"America/Los_Angeles",hour:"2-digit",hourCycle:"h23"}).format(now));
    const expectedNormalOpen=hour>=14||hour<2;
    if(expectedNormalOpen&&!open.every(Boolean)){
      // During a DST gap the schedule engine may not resolve an overnight
      // closing instant. Do not override the live pickup schedule.
      return "I can't confirm current availability from the configured pickup hours. "+scheduleReminder;
    }
  }
  if(open.every(Boolean)){
    if(!context.activeRepresentative)return prefix+"The configured pickup hours indicate the store is within its operating window, but I can't confirm an active Customer Service Representative just now. "+scheduleReminder;
    return prefix+"The configured pickup hours indicate the store is open now. Checkout will confirm the current pickup or delivery availability. "+scheduleReminder;
  }
  if(open.some(Boolean))return "Some configured pickup locations are open now and others are closed. "+scheduleReminder;
  return prefix+"The configured pickup hours indicate the store is closed right now. "+scheduleReminder;
}
export async function loadStoreHoursFaq(tenantId:number,now=new Date()){
  try{
    const {windows}=await loadStorefrontClosures(tenantId);
    if(activeStorefrontClosure(windows,now.getTime()))return formatStoreHoursFaq({closures:windows,schedules:[],activeRepresentative:false},now);
    const locations=await db.select({id:inventoryLocationsTable.id}).from(inventoryLocationsTable).where(and(eq(inventoryLocationsTable.tenantId,tenantId),eq(inventoryLocationsTable.type,"storefront"),eq(inventoryLocationsTable.isActive,true))).limit(51);
    if(locations.length>50)return formatStoreHoursFaq(null,now);
    const schedules=await Promise.all(locations.map(location=>loadPickupSchedule(tenantId,location.id).catch(()=>null)));
    const [shift]=await db.select({id:labTechShiftsTable.id}).from(labTechShiftsTable).innerJoin(usersTable,and(eq(usersTable.tenantId,labTechShiftsTable.tenantId),eq(usersTable.id,labTechShiftsTable.techId))).where(and(eq(labTechShiftsTable.tenantId,tenantId),eq(labTechShiftsTable.status,"active"),isNull(labTechShiftsTable.clockedOutAt),inArray(labTechShiftsTable.boxAssignmentId,["sales-box-1","sales-box-2"]),eq(usersTable.isActive,true),eq(usersTable.status,"approved"))).limit(1);
    return formatStoreHoursFaq({schedules,closures:windows,activeRepresentative:!!shift},now);
  }catch{return formatStoreHoursFaq(null,now);}
}
