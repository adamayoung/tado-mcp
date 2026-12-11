import { awayTools } from './away.js';
import { deviceControlTools } from './deviceControl.js';
import { energyTools } from './energy.js';
import { heatingControlTools } from './heatingControl.js';
import { historyTools } from './history.js';
import { holidayTools } from './holiday.js';
import { homeTools } from './homes.js';
import { homeSettingsTools } from './homeSettings.js';
import { hotWaterTools } from './hotWater.js';
import { hotWaterScheduleTools } from './hotWaterSchedule.js';
import { hotWaterScheduleControlTools } from './hotWaterScheduleControl.js';
import { presenceTools } from './presence.js';
import { presenceControlTools } from './presenceControl.js';
import { roomTools } from './rooms.js';
import { scheduleControlTools } from './scheduleControl.js';
import type { ToolModule } from './types.js';
import { usageTools } from './usage.js';
import { weatherTools } from './weather.js';

export type { ToolModule } from './types.js';

/** Every tool module the server exposes. Add new modules here. */
export const defaultToolModules: readonly ToolModule[] = [
  homeTools,
  roomTools,
  historyTools,
  weatherTools,
  presenceTools,
  hotWaterTools,
  hotWaterScheduleTools,
  heatingControlTools,
  presenceControlTools,
  scheduleControlTools,
  hotWaterScheduleControlTools,
  awayTools,
  deviceControlTools,
  holidayTools,
  energyTools,
  homeSettingsTools,
  usageTools,
];
