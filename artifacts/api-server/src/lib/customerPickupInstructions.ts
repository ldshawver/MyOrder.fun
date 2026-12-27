import { customerVisibleNote } from "./orderStage";

type PickupSettings = { shiftLocationOptions: unknown; pickupInstructionOptions: unknown };

function object(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function exactOption(options: unknown, id: unknown): Record<string, unknown> | null {
  if (!Array.isArray(options) || typeof id !== "string" || !id.trim()) return null;
  const matches = options.map(object).filter(option => option?.id === id);
  return matches.length === 1 ? matches[0] : null;
}

/** Resolve only the location actually selected in this tenant's settings, never a guessed default/address. */
export function snapshotCustomerPickupInstructions(locationId: unknown, note: unknown, settings: PickupSettings) {
  const location = exactOption(settings.shiftLocationOptions, locationId);
  const instruction = exactOption(settings.pickupInstructionOptions, location?.pickupInstructionId);
  const configuredText = customerVisibleNote(instruction?.instructions);
  const customerNote = customerVisibleNote(note);
  const instructions = [...new Set([configuredText, customerNote].filter((text): text is string => !!text))].join("\n\n") || null;
  return {
    customerPickupInstructionId: configuredText && typeof instruction?.id === "string" ? instruction.id : null,
    customerPickupInstructions: instructions,
  };
}

/** New shifts carry a stable server-resolved snapshot, including explicit null.
 * Existing active shifts may use their exact stored location selection and current
 * tenant-configured mapping; absence or a dangling key must not produce guessed directions. */
export function readAssignedPickupInstructions(setupJson: unknown, storedSettings?: PickupSettings): string | null {
  const setup = object(setupJson);
  if (!setup) return null;
  if (Object.prototype.hasOwnProperty.call(setup, "customerPickupInstructions")) {
    return customerVisibleNote(setup.customerPickupInstructions);
  }
  return snapshotCustomerPickupInstructions(setup.shiftLocationId, setup.pickupNote, storedSettings ?? {
    shiftLocationOptions: [], pickupInstructionOptions: [],
  }).customerPickupInstructions;
}

export function parseStoredPickupSettings(input?: { shiftLocationOptions?: string | null; pickupInstructionOptions?: string | null }): PickupSettings {
  const parse = (raw: string | null | undefined): unknown[] => {
    if (!raw) return [];
    try {
      const value: unknown = JSON.parse(raw);
      return Array.isArray(value) ? value : [];
    } catch { return []; }
  };
  return {
    shiftLocationOptions: parse(input?.shiftLocationOptions),
    pickupInstructionOptions: parse(input?.pickupInstructionOptions),
  };
}
