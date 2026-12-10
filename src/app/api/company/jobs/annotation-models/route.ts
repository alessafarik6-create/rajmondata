import { FieldValue } from "firebase-admin/firestore";
import { NextResponse } from "next/server";
import { z } from "zod";
import { verifyCompanyBearerWithPortalAccess } from "@/lib/api-company-auth";

const modelId = z.string().regex(/^[^/]{1,150}$/).refine((id) => id !== "." && id !== "..");
const modelInput = z.object({
  id: modelId.optional(),
  name: z.string().trim().min(1).max(200),
  shape: z.enum(["square", "rectangle", "circle", "point"]),
  widthMm: z.number().finite(),
  heightMm: z.number().finite(),
  color: z.string().trim().min(1).max(64),
  note: z.string().trim().max(2000),
  legendDescription: z.string().trim().max(2000),
});

async function authorize(request: Request) {
  return verifyCompanyBearerWithPortalAccess(request.headers.get("authorization"), {
    moduleId: "jobs",
    method: request.method,
    requireNonAnonymous: true,
  });
}

export async function GET(request: Request) {
  const auth = await authorize(request);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (auth.caller.role === "customer") return NextResponse.json({ error: "Přístup je pouze pro členy firmy." }, { status: 403 });
  const companyId = auth.caller.companyId;
  const models = await auth.db.collection("annotationModels").where("organizationId", "==", companyId)
    .select("organizationId", "name", "shape", "widthMm", "heightMm", "color", "note", "legendDescription", "createdBy")
    .limit(500).get();
  return NextResponse.json({ companyId, models: models.docs.map(doc => ({ ...doc.data(), id: doc.id })) },
    { headers: { "Cache-Control": "private, no-store" } });
}

async function mutate(request: Request) {
  const auth = await authorize(request);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (auth.caller.role === "customer") return NextResponse.json({ error: "Přístup je pouze pro členy firmy." }, { status: 403 });
  const companyId = auth.caller.companyId;
  const { searchParams } = new URL(request.url);
  if (searchParams.get("companyId") !== companyId) {
    return NextResponse.json({ error: "Neplatná organizace." }, { status: 403 });
  }

  const removing = request.method === "DELETE";
  const parsed = removing
    ? z.object({ id: modelId }).safeParse({ id: searchParams.get("id") })
    : modelInput.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Neplatné údaje modelu." }, { status: 400 });

  const col = auth.db.collection("annotationModels");
  const { id } = parsed.data;
  const ref = id ? col.doc(id) : col.doc();
  const payload = modelInput.safeParse(parsed.data);
  const saved = await auth.db.runTransaction(async (tx) => {
    if (id) {
      const current = await tx.get(ref);
      if (current.data()?.organizationId !== companyId) return false;
    }
    if (removing) {
      tx.delete(ref);
    } else if (payload.success) {
      const { name, shape, widthMm, heightMm, color, note, legendDescription } = payload.data;
      const fields = { name, shape, widthMm, heightMm, color, updatedAt: FieldValue.serverTimestamp() };
      if (id) {
        tx.update(ref, { ...fields, note: note || FieldValue.delete(), legendDescription: legendDescription || FieldValue.delete() });
      } else {
        tx.create(ref, { ...fields, organizationId: companyId, note, legendDescription, createdBy: auth.caller.uid, createdAt: FieldValue.serverTimestamp() });
      }
    }
    return true;
  });
  return saved ? NextResponse.json({ id: ref.id }) : NextResponse.json({ error: "Model nebyl nalezen." }, { status: 404 });
}

export const POST = mutate;
export const DELETE = mutate;
