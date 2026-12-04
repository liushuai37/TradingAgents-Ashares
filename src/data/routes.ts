// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The providers serving each capability. The A-share console supplies only the ashares provider.
 * The upstream CLI supplies Tauric, Yahoo and Polymarket according to its own settings.
 * A provider that is not configured, or does not implement the method asked, is skipped.
 */
import type { Capability } from "./capabilities.js";

export type ProviderName = "tauric" | "yahoo" | "polymarket" | "ashares";

export const ROUTES: { readonly [Name in Capability]: readonly ProviderName[] } = {
  quotes: ["ashares", "tauric", "yahoo"],
  priceHistory: ["ashares", "tauric", "yahoo"],
  statements: ["tauric"],
  filings: ["tauric"],
  news: ["tauric"],
  profiles: ["tauric"],
  ownership: ["tauric"],
  corporateActions: ["tauric"],
  technicals: ["tauric"],
  macroSeries: ["tauric"],
  instruments: ["tauric"],
  syntheses: ["tauric"],
  crossSections: ["tauric"],
  markets: ["tauric"],
  predictionMarkets: ["polymarket"],
};
