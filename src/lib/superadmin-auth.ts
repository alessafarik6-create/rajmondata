import { SignJWT } from "jose";
import { cookies } from "next/headers";
import type { NextResponse } from "next/server";

import {
  SUPERADMIN_COOKIE_NAME as COOKIE_NAME,
  JWT_ISSUER,
  JWT_AUDIENCE,
  getSuperadminSigningKey,
  verifySessionToken,
  type SuperadminSession,
} from "./superadmin-auth-edge";

export type { SuperadminSession } from "./superadmin-auth-edge";

const COOKIE_MAX_AGE = 60 * 60 * 24;

function getCookieOptions() {
  // Mobile browsers can be stricter with `SameSite=None` (requires `Secure`),
  // especially on non-HTTPS dev setups. Use `lax` + only enable `secure`
  // in production to ensure the cookie is actually stored and sent.
  const isProd = process.env.NODE_ENV === "production";

  return {
    httpOnly: true,
    secure: isProd,
    sameSite: "lax" as const,
    path: "/",
    maxAge: COOKIE_MAX_AGE,
  };
}

function getClearCookieOptions() {
  const isProd = process.env.NODE_ENV === "production";

  return {
    httpOnly: true,
    secure: isProd,
    sameSite: "lax" as const,
    path: "/",
    maxAge: 0,
    expires: new Date(0),
  };
}

export async function createSession(
  payload: SuperadminSession
): Promise<string> {
  const key = getSuperadminSigningKey();
  if (!key) throw new Error("SUPERADMIN_JWT_SECRET is missing or invalid");

  return new SignJWT({
    username: payload.username,
    role: payload.role,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${COOKIE_MAX_AGE}s`)
    .sign(key);
}

export async function getSessionFromCookie(): Promise<SuperadminSession | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(COOKIE_NAME)?.value;

  if (!token) {
    return null;
  }

  return verifySessionToken(token);
}

type CookieSetterResponse = Pick<NextResponse, "cookies">;

export async function setSessionCookie(
  tokenOrResponse: string | CookieSetterResponse,
  maybeToken?: string
): Promise<void> {
  const options = getCookieOptions();

  if (typeof tokenOrResponse === "string") {
    const cookieStore = await cookies();
    cookieStore.set(COOKIE_NAME, tokenOrResponse, options);
    return;
  }

  if (!maybeToken) {
    throw new Error("Missing token for setSessionCookie(response, token)");
  }

  tokenOrResponse.cookies.set(COOKIE_NAME, maybeToken, options);
}

export async function clearSessionCookie(
  response?: CookieSetterResponse
): Promise<void> {
  const options = getClearCookieOptions();

  if (response) {
    response.cookies.set(COOKIE_NAME, "", options);
    return;
  }

  const cookieStore = await cookies();
  cookieStore.set(COOKIE_NAME, "", options);
}

export function getCookieName(): string {
  return COOKIE_NAME;
}