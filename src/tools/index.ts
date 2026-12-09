import { historyTools } from './history.js';
import { homeTools } from './homes.js';
import { roomTools } from './rooms.js';
import type { ToolModule } from './types.js';
import { usageTools } from './usage.js';

export type { ToolModule } from './types.js';

/** Every tool module the server exposes. Add new modules here. */
export const defaultToolModules: readonly ToolModule[] = [
  homeTools,
  roomTools,
  historyTools,
  usageTools,
];
