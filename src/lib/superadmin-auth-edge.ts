import { jwtVerify } from "jose";

export const SUPERADMIN_COOKIE_NAME = "superadmin_session";

export const JWT_ISSUER = "rajmondata-superadmin";
export const JWT_AUDIENCE = "rajmondata-admin";

export function getSuperadminSigningKey(): Uint8Array | null {
  const productionKey = process.env.NODE_ENV === "production"
    ? process.env.SUPERADMIN_PRODUCTION_JWT_SECRET?.trim()
    : undefined;
  const configured = productionKey || process.env.SUPERADMIN_JWT_SECRET?.trim();
  if (process.env.NODE_ENV === "development" && !configured) {
    return new TextEncoder().encode("local-development-superadmin-key");
  }

  if (!configured || configured === "superadmin-secret-change-in-production") return null;
  const key = new TextEncoder().encode(configured);
  return key.length >= 32 ? key : null;
}

export interface SuperadminSession {
  username: string;
  role: string;
}

export async function verifySessionToken(token: string): Promise<SuperadminSession | null> {
  const key = getSuperadminSigningKey();
  if (!key) return null;

  try {
    const { payload } = await jwtVerify(token, key, {
      algorithms: ["HS256"],
      requiredClaims: ["exp", "iat"],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    const username = typeof payload.username === "string" ? payload.username.trim() : "";
    const role = typeof payload.role === "string" ? payload.role.trim() : "";
    return username && role ? { username, role } : null;
  } catch {
    return null;
  }
}
