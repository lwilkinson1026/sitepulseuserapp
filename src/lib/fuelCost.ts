// What a steady electrical load costs in fuel.
//
// Every watt-hour that leaves the unit is eventually put back by the engine,
// so a load's fuel cost follows from how much electricity the unit gets out
// of a gallon:
//
//   kWh per gallon = charge power into the pack while the engine runs
//                    × share of that which reaches the outlets
//                    ÷ gallons burned per engine hour
//
// The burn rate is the fuel model's (seeded, then calibrated per unit from
// logged refuels). The other two are fixed estimates for this hardware:
// the engine charges at about 25 A into a ~48 V pack, and roughly 85% of
// what goes into the battery comes back out through the inverter. So this
// is an approximation, good for "is this load worth a dollar or ten a day",
// not for billing. Pure functions, no React or Firestore.

export const CHARGE_KW = 1.2;
export const DELIVERY_EFFICIENCY = 0.85;
// Used until the owner enters what they actually pay.
export const DEFAULT_PRICE_PER_GALLON = 4.0;

export interface FuelCost {
  kwhPerGallon: number;
  gallonsPerHour: number;
  costPerHour: number;
  costPerDay: number;
  costPerKwh: number;
}

export function fuelCostOfLoad(
  watts: number | null | undefined,
  burnRateGalPerHour: number,
  pricePerGallon: number,
): FuelCost | null {
  if (typeof watts !== 'number' || !isFinite(watts) || watts < 0) return null;
  if (!(burnRateGalPerHour > 0) || !(pricePerGallon > 0)) return null;
  const kwhPerGallon = (CHARGE_KW * DELIVERY_EFFICIENCY) / burnRateGalPerHour;
  const gallonsPerHour = watts / 1000 / kwhPerGallon;
  const costPerHour = gallonsPerHour * pricePerGallon;
  return {
    kwhPerGallon,
    gallonsPerHour,
    costPerHour,
    costPerDay: costPerHour * 24,
    costPerKwh: pricePerGallon / kwhPerGallon,
  };
}

export function money(v: number): string {
  if (v < 0.995) return `${Math.round(v * 100)}¢`;
  return `$${v.toFixed(v < 100 ? 2 : 0)}`;
}
