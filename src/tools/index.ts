import { homeTools } from './homes.js';
import { hotWaterTools } from './hotWater.js';
import { presenceTools } from './presence.js';
import type { ToolModule } from './types.js';
import { usageTools } from './usage.js';
import { weatherTools } from './weather.js';

export type { ToolModule } from './types.js';

/** Every tool module the server exposes. Add new modules here. */
export const defaultToolModules: readonly ToolModule[] = [
  homeTools,
  usageTools,
  weatherTools,
  presenceTools,
  hotWaterTools,
];
