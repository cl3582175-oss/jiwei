/** Reserved non-message owner. Chat APIs and cleanup must never claim these rows. */
export const UI_OWNER_PREFIX = '@jiwei/ui-owner/'
export const isReservedUiOwner = (id: string): boolean => id.startsWith(UI_OWNER_PREFIX)
export const healthLocationOwner = (vaultId: string): string => `${UI_OWNER_PREFIX}knowledge-health/${vaultId}`
export const HEALTH_LOCATION_COMPONENT = 'location-prefs:v1'
