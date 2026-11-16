export type StaffQueueView = "orders" | "completed" | "info";

export function staffQueueView(path: string): StaffQueueView {
  const pathname = path.split("?")[0] ?? path;
  if (pathname === "/orders") return "orders";
  if (pathname === "/staff/completed" || pathname.startsWith("/staff/completed/")) return "completed";
  return "info";
}

export function visibleStaffPanels(view: StaffQueueView, hasShift: boolean, forceGeneralQueue = false) {
  const info = view === "info";
  return {
    orderCards: view === "orders",
    completedOrders: view === "completed",
    shiftInfo: info && hasShift,
    clockIn: info && !hasShift,
    generalQueue: info && (!hasShift || forceGeneralQueue),
    drawerAccess: info,
    clockOutOnOrders: false,
    laneHeaders: false,
  };
}
