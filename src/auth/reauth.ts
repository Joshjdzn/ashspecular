/** Sensitive-action re-authentication (Sprint 03 §7), checked in the request hook (web/server.ts). */
/** Actions that need a recent proof of identity (§7 sensitive-action reauthentication). */
export const REAUTH_MINUTES = 15;
export const SENSITIVE = /^\/(settings\/security\/(legacy|accounts\/\d+\/(grant|status|password|reset|offboard|role|sessions\/revoke)|roles(\/\d+)?)|settings\/keys|settings\/ai|settings\/ecosystem(\/.*)?|settings\/data(\/.*)?|finance\/invoices\/\d+\/(paid|adjust|payments\/\d+\/reverse)|account\/mfa\/disable|account\/passkeys\/(options|\d+\/remove))$/;
