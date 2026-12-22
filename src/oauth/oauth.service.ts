import { randomBytes } from 'crypto';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { OAuthTokenKind, type OAuthClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AppException } from '../common/exceptions/app.exception';
import { ERROR_CODES } from '../common/constants/error-codes';
import {
  ACCESS_TOKEN_TTL_S,
  AUTHORIZATION_CODE_TTL_S,
  AUTHORIZATION_REQUEST_TTL_S,
  OAUTH_SCOPE,
  REFRESH_TOKEN_TTL_S,
  TOKEN_AUTH_METHODS,
  oauthUrls,
  type TokenAuthMethod,
} from './oauth.constants';
import {
  hashSecret,
  isLoopback,
  newSecret,
  parseRedirectUri,
  pkceMatches,
  redirectUriMatches,
  secretMatches,
} from './oauth-crypto';
import { OAuthError } from './oauth.errors';
import type {
  OAuthAuthorizationRequestDto,
  OAuthGrantDto,
  OAuthRedirectDto,
} from './dto/oauth.dto';

const MAX_REDIRECT_URIS = 10;
// Token use is frequent; record it at most this often.
const LAST_USED_RESOLUTION_MS = 5 * 60_000;

export interface RegistrationRequest {
  redirect_uris?: unknown;
  client_name?: unknown;
  client_uri?: unknown;
  token_endpoint_auth_method?: unknown;
  grant_types?: unknown;
  response_types?: unknown;
}

export interface AuthorizeQuery {
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  state?: string;
  scope?: string;
  resource?: string;
}

/** Client credentials as sent: Basic header or form fields. */
export interface ClientCredentials {
  clientId?: string;
  clientSecret?: string;
  method: 'basic' | 'post' | 'none';
}

export interface TokenRequest {
  grant_type?: string;
  code?: string;
  redirect_uri?: string;
  code_verifier?: string;
  refresh_token?: string;
  resource?: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** Who an access token acts as, and where. */
export interface VerifiedAccess {
  grantId: string;
  clientId: string;
  userId: string;
  spaceId: string;
  scope: string;
}

type AuthorizeOutcome =
  | { kind: 'consent'; location: string }
  | { kind: 'redirect'; location: string };

/**
 * The OAuth 2.1 authorization server for MCP clients (RFC 6749 / OAuth
 * 2.1 draft, PKCE S256 only, RFC 7591 registration, RFC 8707 resource,
 * RFC 7009 revocation). The user signs in with the app's own session and
 * approves on the frontend consent page; each approval is a grant tied to
 * one space.
 */
@Injectable()
export class OAuthService {
  private readonly logger = new Logger(OAuthService.name);
  readonly urls: ReturnType<typeof oauthUrls>;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    this.urls = oauthUrls(config.getOrThrow<string>('FRONTEND_URL'));
  }

  authorizationServerMetadata() {
    return {
      issuer: this.urls.issuer,
      authorization_endpoint: this.urls.authorizationEndpoint,
      token_endpoint: this.urls.tokenEndpoint,
      registration_endpoint: this.urls.registrationEndpoint,
      revocation_endpoint: this.urls.revocationEndpoint,
      scopes_supported: [OAUTH_SCOPE],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: TOKEN_AUTH_METHODS,
      revocation_endpoint_auth_methods_supported: TOKEN_AUTH_METHODS,
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: false,
    };
  }

  protectedResourceMetadata() {
    return {
      resource: this.urls.resource,
      authorization_servers: [this.urls.issuer],
      scopes_supported: [OAUTH_SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'CoinSave',
    };
  }

  /** RFC 7591 dynamic client registration. */
  async register(body: RegistrationRequest) {
    const redirectUris = body.redirect_uris;
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0 ||
      redirectUris.length > MAX_REDIRECT_URIS ||
      !redirectUris.every(
        (uri) =>
          typeof uri === 'string' &&
          uri.length <= 2000 &&
          parseRedirectUri(uri),
      )
    ) {
      throw new OAuthError(
        'invalid_redirect_uri',
        `redirect_uris must be 1-${MAX_REDIRECT_URIS} https or loopback http URLs without a fragment`,
      );
    }
    const name = optionalString(body.client_name, 'client_name', 100);
    const clientUri = optionalString(body.client_uri, 'client_uri', 2000);
    if (clientUri && !clientUri.startsWith('https://')) {
      throw new OAuthError(
        'invalid_client_metadata',
        'client_uri must be https',
      );
    }
    // RFC 7591 default; MCP clients usually ask for "none".
    const method = (body.token_endpoint_auth_method ??
      'client_secret_basic') as TokenAuthMethod;
    if (!TOKEN_AUTH_METHODS.includes(method)) {
      throw new OAuthError(
        'invalid_client_metadata',
        `token_endpoint_auth_method must be one of ${TOKEN_AUTH_METHODS.join(', ')}`,
      );
    }
    if (
      body.grant_types !== undefined &&
      !isSubset(body.grant_types, ['authorization_code', 'refresh_token'])
    ) {
      throw new OAuthError(
        'invalid_client_metadata',
        'Only authorization_code and refresh_token grants are supported',
      );
    }
    if (
      body.response_types !== undefined &&
      !isSubset(body.response_types, ['code'])
    ) {
      throw new OAuthError(
        'invalid_client_metadata',
        'Only the code response type is supported',
      );
    }

    const clientId = `csk_client_${randomBytes(16).toString('base64url')}`;
    const secret = method === 'none' ? undefined : newSecret('csk_secret_');
    const client = await this.prisma.oAuthClient.create({
      data: {
        id: clientId,
        name: name ?? 'Unnamed app',
        redirectUris: redirectUris as string[],
        clientUri,
        tokenEndpointAuthMethod: method,
        secretHash: secret ? hashSecret(secret) : null,
      },
    });
    return {
      client_id: client.id,
      client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_name: client.name,
      ...(client.clientUri ? { client_uri: client.clientUri } : {}),
      redirect_uris: client.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: method,
    };
  }

  /**
   * The /authorize request. Until the client and its redirect URI check
   * out, errors are shown to the user (thrown); after that they go back
   * to the client as a redirect, per RFC 6749 §4.1.2.1.
   */
  async authorize(query: AuthorizeQuery): Promise<AuthorizeOutcome> {
    const client = query.client_id
      ? await this.prisma.oAuthClient.findUnique({
          where: { id: query.client_id },
        })
      : null;
    if (!client) {
      throw new OAuthError('invalid_client', 'Unknown client_id');
    }
    const redirectUri =
      query.redirect_uri ??
      (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
    if (
      !redirectUri ||
      !client.redirectUris.some((uri) => redirectUriMatches(redirectUri, uri))
    ) {
      throw new OAuthError(
        'invalid_request',
        'redirect_uri is missing or not registered for this client',
      );
    }

    const fail = (error: string, description: string): AuthorizeOutcome => ({
      kind: 'redirect',
      location: this.redirectTo(redirectUri, {
        error,
        error_description: description,
        state: query.state,
      }),
    });
    if (query.response_type !== 'code') {
      return fail(
        'unsupported_response_type',
        'Only response_type=code is supported',
      );
    }
    if (
      !query.code_challenge ||
      query.code_challenge_method !== 'S256' ||
      !/^[A-Za-z0-9_-]{43}$/.test(query.code_challenge)
    ) {
      return fail(
        'invalid_request',
        'PKCE with code_challenge_method=S256 is required',
      );
    }
    if (query.resource && !this.isOurResource(query.resource)) {
      return fail('invalid_target', `resource must be ${this.urls.resource}`);
    }
    if (query.state && query.state.length > 1000) {
      return fail('invalid_request', 'state is too long');
    }

    const id = randomBytes(24).toString('base64url');
    await this.prisma.oAuthAuthorizationRequest.create({
      data: {
        id,
        clientId: client.id,
        redirectUri,
        state: query.state,
        codeChallenge: query.code_challenge,
        // Unknown scopes are ignored: there is only one to grant.
        scope: OAUTH_SCOPE,
        resource: this.urls.resource,
        expiresAt: new Date(Date.now() + AUTHORIZATION_REQUEST_TTL_S * 1000),
      },
    });
    return {
      kind: 'consent',
      location: `${this.urls.consentPage}?request=${id}`,
    };
  }

  /** What the consent page shows; the spaces the user can pick from. */
  async getRequest(
    userId: string,
    requestId: string,
  ): Promise<OAuthAuthorizationRequestDto> {
    const request = await this.findRequest(requestId);
    const memberships = await this.prisma.membership.findMany({
      where: { userId },
      orderBy: { joinedAt: 'asc' },
      select: { role: true, space: { select: { id: true, name: true } } },
    });
    const redirect = new URL(request.redirectUri);
    return {
      id: request.id,
      clientName: request.client.name,
      clientUri: request.client.clientUri,
      redirectUri: request.redirectUri,
      redirectHost: redirect.host,
      isLocalhost: isLoopback(redirect),
      scope: request.scope,
      expiresAt: request.expiresAt.toISOString(),
      spaces: memberships.map((m) => ({
        id: m.space.id,
        name: m.space.name,
        role: m.role,
      })),
    };
  }

  async approve(
    userId: string,
    requestId: string,
    spaceId: string,
  ): Promise<OAuthRedirectDto> {
    const request = await this.findRequest(requestId);
    const membership = await this.prisma.membership.findUnique({
      where: { userId_spaceId: { userId, spaceId } },
    });
    if (!membership) {
      throw new AppException(
        ERROR_CODES.FORBIDDEN_NOT_MEMBER,
        HttpStatus.FORBIDDEN,
        'You are not a member of this space',
      );
    }

    const code = newSecret('csk_code_');
    await this.prisma.$transaction(async (tx) => {
      // Single use: a second approve (double click) finds nothing.
      const { count } = await tx.oAuthAuthorizationRequest.deleteMany({
        where: { id: request.id, expiresAt: { gt: new Date() } },
      });
      if (count === 0) throw requestNotFound();
      const grant = await tx.oAuthGrant.create({
        data: {
          clientId: request.clientId,
          userId,
          spaceId,
          scope: request.scope,
          resource: request.resource,
        },
      });
      await tx.oAuthAuthorizationCode.create({
        data: {
          codeHash: hashSecret(code),
          grantId: grant.id,
          redirectUri: request.redirectUri,
          codeChallenge: request.codeChallenge,
          expiresAt: new Date(Date.now() + AUTHORIZATION_CODE_TTL_S * 1000),
        },
      });
    });
    return {
      redirectUrl: this.redirectTo(request.redirectUri, {
        code,
        state: request.state ?? undefined,
      }),
    };
  }

  async deny(requestId: string): Promise<OAuthRedirectDto> {
    const request = await this.findRequest(requestId);
    await this.prisma.oAuthAuthorizationRequest.deleteMany({
      where: { id: request.id },
    });
    return {
      redirectUrl: this.redirectTo(request.redirectUri, {
        error: 'access_denied',
        error_description: 'The user denied access',
        state: request.state ?? undefined,
      }),
    };
  }

  /** The token endpoint: exchanges a code or rotates a refresh token. */
  async token(
    credentials: ClientCredentials,
    body: TokenRequest,
  ): Promise<TokenResponse> {
    const client = await this.authenticateClient(credentials);
    if (body.resource && !this.isOurResource(body.resource)) {
      throw new OAuthError(
        'invalid_target',
        `resource must be ${this.urls.resource}`,
      );
    }
    if (body.grant_type === 'authorization_code') {
      return this.exchangeCode(client, body);
    }
    if (body.grant_type === 'refresh_token') {
      return this.refresh(client, body);
    }
    throw new OAuthError(
      'unsupported_grant_type',
      'grant_type must be authorization_code or refresh_token',
    );
  }

  /** RFC 7009: always succeeds for an authenticated client. */
  async revoke(credentials: ClientCredentials, token?: string): Promise<void> {
    const client = await this.authenticateClient(credentials);
    if (!token) {
      throw new OAuthError('invalid_request', 'token is required');
    }
    const row = await this.prisma.oAuthToken.findUnique({
      where: { tokenHash: hashSecret(token) },
      include: { grant: { select: { clientId: true } } },
    });
    if (!row || row.grant.clientId !== client.id) return;
    // Logging out of a client ends its whole grant.
    await this.revokeGrant(row.grantId);
  }

  /**
   * For the MCP endpoint: who the bearer token acts as. Null when it is
   * unknown, expired, revoked, for another resource, or the user has left
   * the space.
   */
  async verifyAccessToken(token: string): Promise<VerifiedAccess | null> {
    const row = await this.prisma.oAuthToken.findUnique({
      where: { tokenHash: hashSecret(token) },
      include: { grant: true },
    });
    if (
      !row ||
      row.kind !== OAuthTokenKind.ACCESS ||
      row.expiresAt.getTime() <= Date.now() ||
      row.grant.revokedAt ||
      row.grant.resource !== this.urls.resource
    ) {
      return null;
    }
    const { grant } = row;
    const member = await this.prisma.membership.findUnique({
      where: {
        userId_spaceId: { userId: grant.userId, spaceId: grant.spaceId },
      },
      select: { id: true },
    });
    if (!member) return null;
    if (
      !grant.lastUsedAt ||
      Date.now() - grant.lastUsedAt.getTime() > LAST_USED_RESOLUTION_MS
    ) {
      await this.prisma.oAuthGrant.update({
        where: { id: grant.id },
        data: { lastUsedAt: new Date() },
      });
    }
    return {
      grantId: grant.id,
      clientId: grant.clientId,
      userId: grant.userId,
      spaceId: grant.spaceId,
      scope: grant.scope,
    };
  }

  /** "Connected apps" in the user's settings. */
  async listGrants(userId: string): Promise<OAuthGrantDto[]> {
    const grants = await this.prisma.oAuthGrant.findMany({
      where: { userId, revokedAt: null },
      orderBy: { createdAt: 'desc' },
      include: {
        client: { select: { name: true, clientUri: true } },
        space: { select: { id: true, name: true } },
      },
    });
    return grants.map((g) => ({
      id: g.id,
      clientName: g.client.name,
      clientUri: g.client.clientUri,
      spaceId: g.space.id,
      spaceName: g.space.name,
      scope: g.scope,
      createdAt: g.createdAt.toISOString(),
      lastUsedAt: g.lastUsedAt?.toISOString() ?? null,
    }));
  }

  async deleteGrant(userId: string, grantId: string): Promise<void> {
    const grant = await this.prisma.oAuthGrant.findFirst({
      where: { id: grantId, userId, revokedAt: null },
      select: { id: true },
    });
    if (!grant) {
      throw new AppException(
        ERROR_CODES.OAUTH_GRANT_NOT_FOUND,
        HttpStatus.NOT_FOUND,
        'Connected app not found',
      );
    }
    await this.revokeGrant(grant.id);
  }

  @Cron('30 3 * * *', { name: 'oauthCleanup', timeZone: 'Europe/Kyiv' })
  async cleanup(): Promise<void> {
    const now = new Date();
    const dayAgo = new Date(now.getTime() - 24 * 3_600_000);
    const monthAgo = new Date(now.getTime() - 30 * 24 * 3_600_000);
    try {
      await this.prisma.$transaction([
        this.prisma.oAuthAuthorizationRequest.deleteMany({
          where: { expiresAt: { lt: now } },
        }),
        this.prisma.oAuthAuthorizationCode.deleteMany({
          where: { expiresAt: { lt: dayAgo } },
        }),
        this.prisma.oAuthToken.deleteMany({
          where: { expiresAt: { lt: now } },
        }),
        this.prisma.oAuthGrant.deleteMany({
          where: { revokedAt: { lt: monthAgo } },
        }),
        // Registered but never used (no grant) for a month.
        this.prisma.oAuthClient.deleteMany({
          where: { createdAt: { lt: monthAgo }, grants: { none: {} } },
        }),
      ]);
    } catch (error) {
      this.logger.error(`OAuth cleanup failed: ${(error as Error).message}`);
    }
  }

  private async exchangeCode(
    client: OAuthClient,
    body: TokenRequest,
  ): Promise<TokenResponse> {
    if (!body.code || !body.code_verifier) {
      throw new OAuthError(
        'invalid_request',
        'code and code_verifier are required',
      );
    }
    const code = await this.prisma.oAuthAuthorizationCode.findUnique({
      where: { codeHash: hashSecret(body.code) },
      include: { grant: true },
    });
    if (!code || code.grant.clientId !== client.id) {
      throw invalidGrant('Unknown authorization code');
    }
    if (code.usedAt) {
      // A replayed code: whoever has it may have stolen it.
      await this.revokeGrant(code.grantId);
      throw invalidGrant('The authorization code was already used');
    }
    if (code.expiresAt.getTime() <= Date.now() || code.grant.revokedAt) {
      throw invalidGrant('The authorization code expired');
    }
    if (
      body.redirect_uri !== undefined &&
      body.redirect_uri !== code.redirectUri
    ) {
      throw invalidGrant(
        'redirect_uri does not match the authorization request',
      );
    }
    if (!pkceMatches(body.code_verifier, code.codeChallenge)) {
      throw invalidGrant('code_verifier does not match the code_challenge');
    }
    const { count } = await this.prisma.oAuthAuthorizationCode.updateMany({
      where: { codeHash: code.codeHash, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (count === 0) {
      await this.revokeGrant(code.grantId);
      throw invalidGrant('The authorization code was already used');
    }
    return this.issueTokens(code.grantId, code.grant.scope);
  }

  private async refresh(
    client: OAuthClient,
    body: TokenRequest,
  ): Promise<TokenResponse> {
    if (!body.refresh_token) {
      throw new OAuthError('invalid_request', 'refresh_token is required');
    }
    const row = await this.prisma.oAuthToken.findUnique({
      where: { tokenHash: hashSecret(body.refresh_token) },
      include: { grant: true },
    });
    if (
      !row ||
      row.kind !== OAuthTokenKind.REFRESH ||
      row.grant.clientId !== client.id
    ) {
      throw invalidGrant('Unknown refresh token');
    }
    if (row.usedAt) {
      // Rotated already: a copy is in someone else's hands.
      await this.revokeGrant(row.grantId);
      throw invalidGrant('The refresh token was already used');
    }
    if (row.expiresAt.getTime() <= Date.now() || row.grant.revokedAt) {
      throw invalidGrant('The refresh token expired or was revoked');
    }
    const { count } = await this.prisma.oAuthToken.updateMany({
      where: { id: row.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (count === 0) {
      await this.revokeGrant(row.grantId);
      throw invalidGrant('The refresh token was already used');
    }
    return this.issueTokens(row.grantId, row.grant.scope);
  }

  private async issueTokens(
    grantId: string,
    scope: string,
  ): Promise<TokenResponse> {
    const access = newSecret('csk_at_');
    const refresh = newSecret('csk_rt_');
    const now = Date.now();
    await this.prisma.oAuthToken.createMany({
      data: [
        {
          grantId,
          kind: OAuthTokenKind.ACCESS,
          tokenHash: hashSecret(access),
          expiresAt: new Date(now + ACCESS_TOKEN_TTL_S * 1000),
        },
        {
          grantId,
          kind: OAuthTokenKind.REFRESH,
          tokenHash: hashSecret(refresh),
          expiresAt: new Date(now + REFRESH_TOKEN_TTL_S * 1000),
        },
      ],
    });
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: refresh,
      scope,
    };
  }

  private async authenticateClient(
    credentials: ClientCredentials,
  ): Promise<OAuthClient> {
    const client = credentials.clientId
      ? await this.prisma.oAuthClient.findUnique({
          where: { id: credentials.clientId },
        })
      : null;
    if (!client) {
      throw new OAuthError(
        'invalid_client',
        'Unknown client',
        HttpStatus.UNAUTHORIZED,
      );
    }
    if (client.secretHash) {
      if (
        !credentials.clientSecret ||
        !secretMatches(credentials.clientSecret, client.secretHash)
      ) {
        throw new OAuthError(
          'invalid_client',
          'Client authentication failed',
          HttpStatus.UNAUTHORIZED,
        );
      }
    }
    return client;
  }

  private async revokeGrant(grantId: string): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.oAuthGrant.update({
        where: { id: grantId },
        data: { revokedAt: new Date() },
      }),
      this.prisma.oAuthToken.deleteMany({ where: { grantId } }),
    ]);
  }

  private async findRequest(requestId: string) {
    const request = await this.prisma.oAuthAuthorizationRequest.findUnique({
      where: { id: requestId },
      include: { client: true },
    });
    if (!request || request.expiresAt.getTime() <= Date.now()) {
      throw requestNotFound();
    }
    return request;
  }

  // RFC 8707 resource: our MCP URL; scheme and host case-insensitive, a
  // trailing slash tolerated.
  private isOurResource(resource: string): boolean {
    try {
      const url = new URL(resource);
      const ours = new URL(this.urls.resource);
      return (
        !url.hash &&
        !url.search &&
        url.origin === ours.origin &&
        url.pathname.replace(/\/+$/, '') === ours.pathname
      );
    } catch {
      return false;
    }
  }

  private redirectTo(
    redirectUri: string,
    params: Record<string, string | undefined>,
  ): string {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    // RFC 9207: lets the client check who answered (mix-up attacks).
    url.searchParams.set('iss', this.urls.issuer);
    return url.toString();
  }
}

function optionalString(
  value: unknown,
  field: string,
  max: number,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new OAuthError(
      'invalid_client_metadata',
      `${field} must be a string of 1-${max} characters`,
    );
  }
  return value;
}

function isSubset(value: unknown, allowed: string[]): boolean {
  return (
    Array.isArray(value) &&
    value.every((v) => typeof v === 'string' && allowed.includes(v))
  );
}

function invalidGrant(description: string): OAuthError {
  return new OAuthError('invalid_grant', description);
}

function requestNotFound(): AppException {
  return new AppException(
    ERROR_CODES.OAUTH_REQUEST_NOT_FOUND,
    HttpStatus.NOT_FOUND,
    'This authorization request expired or was already answered',
  );
}
