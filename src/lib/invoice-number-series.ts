/**
 * Jednoznačné číslování dokladů podle řady (prefix + rok + pořadové číslo).
 * Ukládá se do companies/{companyId}/settings/documentCounters
 */

import type { Firestore, Transaction } from "firebase/firestore";
import { doc, runTransaction, serverTimestamp } from "firebase/firestore";

export type InvoiceSeriesKey = "ZF" | "DD" | "FV" | "FA" | "OBJ";

const COUNTERS_DOC = "documentCounters";

function fieldKey(series: InvoiceSeriesKey, year: number): string {
  return `${series}_${year}`;
}

/**
 * Přidělí další číslo v řadě, např. ZF-2026-001.
 * Atomicky přes transakci — bez kolizí při paralelních požadavcích.
 */
export async function allocateNextDocumentNumber(
  firestore: Firestore,
  companyId: string,
  series: InvoiceSeriesKey
): Promise<string> {
  return runTransaction(firestore, (tx) =>
    allocateDocumentNumberInTransaction(tx, firestore, companyId, series)
  );
}

export async function allocateDocumentNumberInTransaction(
  tx: Transaction,
  firestore: Firestore,
  companyId: string,
  series: InvoiceSeriesKey,
  year = new Date().getFullYear()
): Promise<string> {
  const key = fieldKey(series, year);
  const ref = doc(firestore, "companies", companyId, "settings", COUNTERS_DOC);
  const snap = await tx.get(ref);
  const data = snap.exists() ? snap.data() : {};
  const next = (Number(data[key]) || 0) + 1;

  tx.set(ref, {
    [key]: next,
    updatedAt: serverTimestamp(),
  }, { merge: true });

  return `${series}-${year}-${String(next).padStart(3, "0")}`;
}
