import { HOME_ID } from '../fakeTado.js';

/** Fixture keys and tado-shaped bodies for the weather, presence and hot water tools. */
export const WEATHER = `my /api/v2/homes/${HOME_ID}/weather`;
export const STATE = `my /api/v2/homes/${HOME_ID}/state`;
export const PHONES = `my /api/v2/homes/${HOME_ID}/mobileDevices`;
export const AIR = `hops /homes/${HOME_ID}/airComfort`;
export const DHW = `hops /homes/${HOME_ID}/programmer/domesticHotWater/state`;

export const weatherBody = {
  solarIntensity: { type: 'PERCENTAGE', percentage: 41.3, timestamp: '2026-12-09T11:55:00.000Z' },
  outsideTemperature: {
    celsius: 7.84,
    fahrenheit: 46.11,
    timestamp: '2026-12-09T11:55:00.000Z',
    type: 'TEMPERATURE',
    precision: { celsius: 0.01, fahrenheit: 0.01 },
  },
  weatherState: {
    type: 'WEATHER_STATE',
    value: 'CLOUDY_PARTLY',
    timestamp: '2026-12-09T11:55:00.000Z',
  },
};

export const airBody = {
  freshness: { value: 'FAIR', lastOpenWindow: '2026-12-09T08:12:00Z' },
  comfort: [
    {
      roomId: 1,
      temperatureLevel: 'COMFY',
      humidityLevel: 'HUMID',
      coordinate: { radial: 0.4, angular: 120 },
    },
    {
      roomId: 2,
      temperatureLevel: 'COLD',
      humidityLevel: 'COMFY',
      coordinate: { radial: 0.8, angular: 300 },
    },
  ],
};

export const stateBody = {
  presence: 'HOME',
  presenceLocked: false,
  showHomePresenceSwitchButton: true,
};

export const SECRET_PLACE = 'secret-model-x';
export const phonesBody = [
  {
    name: 'Phone A',
    id: 101,
    settings: { geoTrackingEnabled: true, pushNotifications: {} },
    location: {
      stale: false,
      atHome: true,
      bearingFromHome: { degrees: 90, radians: 1.57 },
      relativeDistanceFromHomeFence: 0,
    },
    deviceMetadata: { platform: 'iOS', osVersion: '26.1', model: SECRET_PLACE, locale: 'en' },
  },
  {
    name: 'Phone B',
    id: 102,
    settings: { geoTrackingEnabled: true },
    location: {
      stale: true,
      atHome: false,
      bearingFromHome: { degrees: 270, radians: 4.71 },
      relativeDistanceFromHomeFence: 0.73,
    },
    deviceMetadata: { platform: 'Android', osVersion: '16', model: 'Pixel', locale: 'en' },
  },
  { name: 'Tablet', id: 103, settings: { geoTrackingEnabled: false }, deviceMetadata: {} },
];

export const dhwBody = {
  state: 'SCHEDULE_ON',
  nextStateChange: '2026-12-09T21:00:00Z',
  setpoint: { value: 55 },
  setpointConstraints: { min: 30, max: 65 },
};

export const rateLimited = () =>
  new Response('{}', {
    status: 429,
    headers: {
      'ratelimit-policy': '"perday";q=20000;w=86400',
      ratelimit: '"perday";r=0;t=3600',
    },
  });

export const forbidden = () => new Response('{"errors":[{"code":"forbidden"}]}', { status: 403 });
