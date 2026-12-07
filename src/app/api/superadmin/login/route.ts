import { getSuperadminSigningKey } from "@/lib/superadmin-auth-edge";
import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { createSession, setSessionCookie } from "@/lib/superadmin-auth";
import { getAdminFirestore } from "@/lib/firebase-admin";
import { clientIpFromHeaders, hashIp } from "@/lib/security/ip-hash";
import { trackSuperadminFailedLogin } from "@/lib/security/auth-failure-tracker";

export async function POST(request: NextRequest) {
  if (!getSuperadminSigningKey()) {
    return NextResponse.json({ error: "Přihlášení do administrace není nakonfigurováno." }, { status: 503 });
  }

  try {
    const body = await request.json();
    const { username, password } = body as {
      username?: string;
      password?: string;
    };

    if (
      !username ||
      typeof username !== "string" ||
      !password ||
      typeof password !== "string"
    ) {
      return NextResponse.json(
        { error: "Uživatelské jméno a heslo jsou povinné." },
        { status: 400 }
      );
    }

    const trimmedUsername = username.trim().toLowerCase();

    if (!trimmedUsername || !password) {
      return NextResponse.json(
        { error: "Uživatelské jméno a heslo jsou povinné." },
        { status: 400 }
      );
    }

    // 1) Check env-based superadmin (first account)
    const envUser = process.env.SUPERADMIN_USERNAME?.trim().toLowerCase();
    const envHash = process.env.SUPERADMIN_PASSWORD_HASH;

    if (envUser && envHash && trimmedUsername === envUser) {
      const match = await bcrypt.compare(password, envHash);

      if (match) {
        const token = await createSession({
          username: envUser,
          role: "superadmin",
        });

        const response = NextResponse.json(
          { ok: true, username: envUser },
          { status: 200 }
        );

        await setSessionCookie(response, token);

        console.log("[superadmin/login] success", {
          source: "env",
          username: envUser,
          cookieName: "superadmin_session",
        });
        console.log("[superadmin/login] cookie set");

        return response;
      }
    }

    // 2) Check Firestore superadmins collection
    const db = getAdminFirestore();

    if (db) {
      const snapshot = await db
        .collection("superadmins")
        .where("username", "==", trimmedUsername)
        .limit(1)
        .get();

      const doc = snapshot.docs[0];

      if (doc?.exists) {
        const data = doc.data();

        if (data.active === false) {
          return NextResponse.json(
            { error: "Účet je deaktivován." },
            { status: 403 }
          );
        }

        const passwordHash = data.passwordHash as string | undefined;

        if (passwordHash && (await bcrypt.compare(password, passwordHash))) {
          const token = await createSession({
            username: trimmedUsername,
            role: data.role || "superadmin",
          });

          const response = NextResponse.json(
            { ok: true, username: trimmedUsername },
            { status: 200 }
          );

          await setSessionCookie(response, token);

          console.log("[superadmin/login] success", {
            source: "firestore",
            username: trimmedUsername,
            cookieName: "superadmin_session",
          });
          console.log("[superadmin/login] cookie set");

          return response;
        }
      }
    }

    // 3) Development-only fallback
    const defaultAdminHash =
      "$2b$10$yMX2YP.El8mahLEUNc/MuJ0VxcKZi6js5Bqfr1jD6nZ5USCXRMi";

    if (
      process.env.NODE_ENV === "development" &&
      trimmedUsername === "admin" &&
      (await bcrypt.compare(password, defaultAdminHash))
    ) {
      const token = await createSession({
        username: "admin",
        role: "superadmin",
      });

      const response = NextResponse.json(
        { ok: true, username: "admin" },
        { status: 200 }
      );

      await setSessionCookie(response, token);

      console.log("[superadmin/login] success", {
        source: "development-fallback",
        username: "admin",
        cookieName: "superadmin_session",
      });
      console.log("[superadmin/login] cookie set");

      return response;
    }

    console.warn("[superadmin/login] invalid credentials", {
      username: trimmedUsername,
    });

    const dbFail = getAdminFirestore();
    if (dbFail) {
      const ipHash = hashIp(clientIpFromHeaders(request.headers));
      void trackSuperadminFailedLogin(
        dbFail,
        ipHash,
        request.headers.get("user-agent") || ""
      );
    }

    return NextResponse.json(
      { error: "Neplatné uživatelské jméno nebo heslo." },
      { status: 401 }
    );
  } catch (error) {
    console.error("[superadmin/login] error:", error);

    return NextResponse.json(
      { error: "Přihlášení se nezdařilo. Zkuste to znovu." },
      { status: 500 }
    );
  }
}