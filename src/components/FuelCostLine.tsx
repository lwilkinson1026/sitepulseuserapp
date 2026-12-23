// "What is this load costing me in fuel" for the dashboard's output tile.
//
// Takes the live output watts and prices them with the unit's own burn rate
// and the owner's fuel price (lib/fuelCost). Approximate by design.

import React from 'react';
import { StyleSheet, Text } from 'react-native';
import { useFuelModel } from '../hooks/useFuelModel';
import { DEFAULT_PRICE_PER_GALLON, fuelCostOfLoad, money } from '../lib/fuelCost';
import { colors, fonts, tracking, typeScale } from '../theme';

type FuelCostLineProps = {
  unitId: string | null;
  watts: number | null | undefined;
};

export function FuelCostLine({ unitId, watts }: FuelCostLineProps) {
  const { model, settings } = useFuelModel(unitId);
  const assumed = typeof settings.pricePerGallon !== 'number';
  const price = assumed ? DEFAULT_PRICE_PER_GALLON : (settings.pricePerGallon as number);
  const cost = fuelCostOfLoad(watts, model.burnRateGalPerHour, price);
  if (!cost) return null;
  return (
    <Text style={styles.line}>
      {`Fuel cost at this draw  ~${money(cost.costPerHour)}/hr  ·  ~${money(cost.costPerDay)}/day`}
      {`\n~${money(cost.costPerKwh)} per kWh at $${price.toFixed(2)}/gal${assumed ? ' (assumed price)' : ''}`}
    </Text>
  );
}

const styles = StyleSheet.create({
  line: {
    color: colors.textBody,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoLG,
    letterSpacing: tracking.monoCaps,
    lineHeight: 18,
    textTransform: 'uppercase',
  },
});
