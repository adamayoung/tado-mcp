/** tado's OAuth server: device-code sign-in and token refresh. */
export const TADO_LOGIN_URL = 'https://login.tado.com/oauth2/';

/** Account, home details, presence, weather, phones and day reports (shared with older tado). */
export const TADO_MY_API_URL = 'https://my.tado.com/api/v2/';

/** tado X: rooms, devices, schedules, manual control, quick actions and hot water. */
export const TADO_HOPS_URL = 'https://hops.tado.com/';

/**
 * tado's app GraphQL API. Used only to make a device flash when hops has no identify endpoint
 * for it (community clients disagree on which one tado X uses).
 */
export const TADO_GRAPHQL_URL = 'https://ext.api.tado.com/apps/';

/** Heating running times per day, for the whole home and each room. */
export const TADO_MINDER_URL = 'https://minder.tado.com/v1/';

/**
 * Energy IQ: the gas or electricity tariffs and meter readings a user enters so tado can estimate
 * heating costs. Known from community clients only.
 */
export const TADO_ENERGY_URL = 'https://energy-insights.tado.com/api/';

/**
 * The public OAuth client id that tado documents for REST API access and its own apps use. It has
 * no secret. Overridable with TADO_CLIENT_ID in case tado changes it.
 */
export const TADO_CLIENT_ID = '1bb50063-6b0c-4d11-bd99-387f4a91cc46';
