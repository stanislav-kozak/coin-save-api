// The one scope: act as the user in the space they picked on consent.
export const OAUTH_SCOPE = 'coinsave';

export const ACCESS_TOKEN_TTL_S = 60 * 60;
export const REFRESH_TOKEN_TTL_S = 30 * 24 * 60 * 60;
export const AUTHORIZATION_CODE_TTL_S = 5 * 60;
export const AUTHORIZATION_REQUEST_TTL_S = 10 * 60;

export const TOKEN_AUTH_METHODS = [
  'none',
  'client_secret_basic',
  'client_secret_post',
] as const;
export type TokenAuthMethod = (typeof TOKEN_AUTH_METHODS)[number];

/**
 * Where this server lives: the app origin (frontend and API share it), so
 * the issuer is FRONTEND_URL and the protected resource is its /api/mcp.
 */
export function oauthUrls(frontendUrl: string) {
  const issuer = frontendUrl.replace(/\/+$/, '');
  return {
    issuer,
    resource: `${issuer}/api/mcp`,
    authorizationEndpoint: `${issuer}/api/oauth/authorize`,
    tokenEndpoint: `${issuer}/api/oauth/token`,
    registrationEndpoint: `${issuer}/api/oauth/register`,
    revocationEndpoint: `${issuer}/api/oauth/revoke`,
    consentPage: `${issuer}/oauth/consent`,
    protectedResourceMetadata: `${issuer}/.well-known/oauth-protected-resource/api/mcp`,
  };
}
