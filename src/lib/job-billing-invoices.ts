/**
 * Zálohové faktury a daňové doklady k přijaté platbě — vazba na smlouvu o dílo a zakázku.
 */

import type { Firestore } from "firebase/firestore";
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  updateDoc,
  where,
} from "firebase/firestore";
import type { InvoiceCustomerSnapshot } from "@/lib/invoice-customer-snapshot";
import {
  invoiceRecipientAddressLines,
  invoiceRecipientDisplayName,
  snapshotFromInvoiceRecord,
} from "@/lib/invoice-customer-snapshot";
import { isActiveFirestoreDoc } from "@/lib/document-soft-delete";
import { softDeleteLinkedDocumentsForInvoice } from "@/lib/portal-invoice-documents-sync";
import {
  computeExpenseAmountsFromInput,
  normalizeVatRate,
  roundMoney2,
  type JobBudgetBreakdown,
  type VatRatePercent,
} from "@/lib/vat-calculations";
import { computeDepositAmountKc } from "@/lib/work-contract-deposit";
import type { JobBudgetType } from "@/lib/vat-calculations";
import {
  buildAdvanceInvoiceHtml,
  buildFinalSettlementInvoiceHtml,
  buildTaxReceiptHtml,
  singleLineFromGross,
  type InvoiceLineRow,
  type SettlementAdvanceRow,
} from "@/lib/invoice-a4-html";
import { withIssuedInvoicePdfHtml } from "@/lib/invoice-pdf-template";
import {
  assertSettlementCanBeIssued,
  computeJobSettlement,
  JOB_VAT_REGIME,
  REVERSE_CHARGE_INVOICE_NOTE_CS,
  type JobSettlementComputation,
} from "@/lib/jobs/job-financial-settlement";
import type { JobWorkBudgetAdvanceDoc } from "@/lib/work-budget-advances";
import type { JobWorkBudgetItemDoc } from "@/lib/work-budget-types";
import { allocateDocumentNumberInTransaction, allocateNextDocumentNumber } from "@/lib/invoice-number-series";
import {
  type OrgBankAccountRow,
  buildInvoicePaymentQr,
  formatBankBlockPlainLines,
  formatCustomerPartyLines,
  formatSupplierPartyLines,
  resolvePaymentAccount,
  resolveInvoiceRecipient,
  resolveInvoiceVariableSymbol,
} from "@/lib/invoice-billing-meta";

export type { OrgBankAccountRow } from "@/lib/invoice-billing-meta";

export const JOB_INVOICE_TYPES = {
  ADVANCE: "advance_invoice",
  TAX_RECEIPT: "tax_receipt_received_payment",
  FINAL_INVOICE: "final_invoice",
} as const;

export const INVOICE_SUBTYPE_SETTLEMENT = "settlement_invoice" as const;

export type JobInvoiceType =
  (typeof JOB_INVOICE_TYPES)[keyof typeof JOB_INVOICE_TYPES];

export type WorkContractLike = {
  id: string;
  contractNumber?: string | null;
  /** Objednatel dle smlouvy o dílo */
  client?: string | null;
  /** Dodavatel (firma) dle smlouvy — nepoužívat jako odběratele faktury. */
  contractor?: string | null;
  bankAccountId?: string | null;
  bankAccountNumber?: string | null;
  depositAmount?: string | number | null;
  depositPercentage?: string | number | null;
  zalohovaCastka?: string | number | null;
  zalohovaProcenta?: string | number | null;
  /** Dodatek vs. hlavní smlouva — pro výběr „primární“ smlouvy k zálohám. */
  documentRole?: string | null;
};

/** Volitelný výchozí / vybraný účet přímo na zakázce (jobs/{id}). */
export type JobBankLike = {
  bankAccountId?: string | null;
  bankAccountNumber?: string | null;
};

async function loadWorkContractBankSnapshot(
  firestore: Firestore,
  companyId: string,
  jobId: string | undefined,
  sourceContractId: string | null | undefined
): Promise<{ bankAccountId: string | null; bankAccountNumber: string | null } | null> {
  const jid = String(jobId ?? "").trim();
  const cid = String(sourceContractId ?? "").trim();
  if (!jid || !cid) return null;
  try {
    const cref = doc(
      firestore,
      "companies",
      companyId,
      "jobs",
      jid,
      "workContracts",
      cid
    );
    const cs = await getDoc(cref);
    if (!cs.exists()) return null;
    const d = cs.data() as { bankAccountId?: unknown; bankAccountNumber?: unknown };
    return {
      bankAccountId: d.bankAccountId != null ? String(d.bankAccountId).trim() : null,
      bankAccountNumber:
        d.bankAccountNumber != null ? String(d.bankAccountNumber).trim() : null,
    };
  } catch {
    return null;
  }
}

async function loadJobBankSnapshot(
  firestore: Firestore,
  companyId: string,
  jobId: string | undefined
): Promise<{ bankAccountId: string | null; bankAccountNumber: string | null } | null> {
  const jid = String(jobId ?? "").trim();
  if (!jid) return null;
  try {
    const jref = doc(firestore, "companies", companyId, "jobs", jid);
    const js = await getDoc(jref);
    if (!js.exists()) return null;
    const d = js.data() as { bankAccountId?: unknown; bankAccountNumber?: unknown };
    return {
      bankAccountId: d.bankAccountId != null ? String(d.bankAccountId).trim() : null,
      bankAccountNumber:
        d.bankAccountNumber != null ? String(d.bankAccountNumber).trim() : null,
    };
  } catch {
    return null;
  }
}

function paymentMessageForInvoice(invoiceNumber: string, jobName: string): string {
  const inv = String(invoiceNumber || "").trim();
  const job = String(jobName || "").trim();
  if (inv && job) return `${inv} - ${job}`;
  return inv || job || "Platba faktury";
}

function numStr(v: unknown): string {
  if (v == null) return "";
  return String(v);
}

/** Částka zálohy v Kč (stejná logika jako ve smlouvě) — rozpočet = hrubý rozpočet zakázky. */
export function depositGrossKcFromContract(
  contract: WorkContractLike,
  budgetGross: number | null
): number {
  const amt = numStr(contract.depositAmount ?? contract.zalohovaCastka);
  const pct = numStr(contract.depositPercentage ?? contract.zalohovaProcenta);
  return computeDepositAmountKc({
    depositAmountStr: amt,
    depositPercentStr: pct,
    budgetKc: budgetGross,
  });
}

export function hasAdvanceTerms(
  contract: WorkContractLike,
  budgetGross: number | null
): boolean {
  const kc = depositGrossKcFromContract(contract, budgetGross);
  return kc > 0;
}

/**
 * Preferuje smlouvu (ne dodatek) s vyplněnou zálohou; jinak první vhodný záznam.
 */
export function selectPrimaryWorkContractForBilling(
  contracts: WorkContractLike[],
  budgetGross: number | null
): WorkContractLike | null {
  if (!contracts.length) return null;
  const isAddendum = (c: WorkContractLike) =>
    String(c.documentRole ?? "").trim() === "addendum";
  const nonAdd = contracts.filter((c) => !isAddendum(c));
  const pool = nonAdd.length ? nonAdd : contracts;
  for (const c of pool) {
    if (hasAdvanceTerms(c, budgetGross)) return c;
  }
  return pool[0] ?? null;
}

function splitGrossToNetVat(
  amountGross: number,
  vatRate: VatRatePercent
): { amountNet: number; vatAmount: number; amountGross: number } {
  return computeExpenseAmountsFromInput({
    amountInput: roundMoney2(amountGross),
    amountType: "gross",
    vatRate,
  });
}

export function variableSymbolFromInvoiceNumber(invoiceNumber: string): string {
  const d = invoiceNumber.replace(/\D/g, "");
  if (d.length >= 4) return d.slice(0, 10);
  return invoiceNumber.replace(/\s/g, "").slice(0, 20) || invoiceNumber;
}

export type ManualAdvanceLineInput = {
  description: string;
  quantity: number;
  unit: string;
  unitPriceNet: number;
  vatRate: VatRatePercent;
};

export function computeManualAdvanceTotals(lines: ManualAdvanceLineInput[]): {
  rows: InvoiceLineRow[];
  amountNet: number;
  vatAmount: number;
  amountGross: number;
} {
  const rows: InvoiceLineRow[] = [];
  let amountNet = 0;
  let vatAmount = 0;
  let amountGross = 0;
  for (const L of lines) {
    const q = Math.max(0, roundMoney2(L.quantity));
    const lineNet = roundMoney2(q * roundMoney2(L.unitPriceNet));
    const vat = roundMoney2((lineNet * L.vatRate) / 100);
    const gross = roundMoney2(lineNet + vat);
    rows.push({
      description: L.description.trim() || "Položka",
      quantity: q,
      unit: (L.unit || "ks").trim() || "ks",
      unitPriceNet: roundMoney2(L.unitPriceNet),
      vatRate: L.vatRate,
      lineNet,
      lineVat: vat,
      lineGross: gross,
    });
    amountNet += lineNet;
    vatAmount += vat;
    amountGross += gross;
  }
  return {
    rows,
    amountNet: roundMoney2(amountNet),
    vatAmount: roundMoney2(vatAmount),
    amountGross: roundMoney2(amountGross),
  };
}

/** Položky z uloženého dokladu → vstup pro úpravu (kompatibilní se starým `unitPrice`). */
export function invoiceItemsToManualLines(inv: Record<string, unknown>): ManualAdvanceLineInput[] {
  const items = inv.items;
  if (!Array.isArray(items) || items.length === 0) {
    return [
      {
        description: "",
        quantity: 1,
        unit: "ks",
        unitPriceNet: 0,
        vatRate: 21,
      },
    ];
  }
  return items.map((raw) => {
    const it = raw as Record<string, unknown>;
    const up =
      typeof it.unitPriceNet === "number"
        ? it.unitPriceNet
        : typeof it.unitPrice === "number"
          ? it.unitPrice
          : Number(it.unitPriceNet ?? it.unitPrice) || 0;
    return {
      description: String(it.description ?? "").trim() || "Položka",
      quantity: Math.max(0, Number(it.quantity) || 0),
      unit: String(it.unit ?? "ks").trim() || "ks",
      unitPriceNet: roundMoney2(up),
      vatRate: normalizeVatRate(Number(it.vatRate) || 21),
    };
  });
}

function itemsRowsForFirestore(rows: InvoiceLineRow[]) {
  return rows.map((r) => ({
    description: r.description,
    quantity: r.quantity,
    unit: r.unit,
    unitPriceNet: r.unitPriceNet,
    vatRate: r.vatRate,
    lineNet: r.lineNet,
    lineVat: r.lineVat,
    lineGross: r.lineGross,
  }));
}

function representativeVatRate(rows: InvoiceLineRow[]): VatRatePercent {
  if (rows.length === 0) return 21;
  const first = rows[0].vatRate;
  const allSame = rows.every((r) => r.vatRate === first);
  return allSame ? normalizeVatRate(first) : 21;
}

export async function findExistingAdvanceForContract(
  firestore: Firestore,
  companyId: string,
  jobId: string,
  sourceContractId: string
): Promise<boolean> {
  const q = query(
    collection(firestore, "companies", companyId, "invoices"),
    where("jobId", "==", jobId),
    limit(80)
  );
  const snap = await getDocs(q);
  for (const d of snap.docs) {
    const x = d.data() as { type?: string; sourceContractId?: string };
    if (!isActiveFirestoreDoc(x)) continue;
    if (
      x.type === JOB_INVOICE_TYPES.ADVANCE &&
      x.sourceContractId === sourceContractId
    ) {
      return true;
    }
  }
  return false;
}

export async function sumTaxReceiptsPaidGrossForAdvance(
  firestore: Firestore,
  companyId: string,
  relatedInvoiceId: string
): Promise<number> {
  const q = query(
    collection(firestore, "companies", companyId, "invoices"),
    where("relatedInvoiceId", "==", relatedInvoiceId),
    limit(50)
  );
  const snap = await getDocs(q);
  let s = 0;
  for (const d of snap.docs) {
    const x = d.data() as {
      type?: string;
      amountGross?: unknown;
    };
    if (!isActiveFirestoreDoc(x)) continue;
    if (x.type !== JOB_INVOICE_TYPES.TAX_RECEIPT) continue;
    s += Number(x.amountGross) || 0;
  }
  return roundMoney2(s);
}

export async function createAdvanceInvoiceFromContract(params: {
  firestore: Firestore;
  companyId: string;
  jobId: string;
  jobName: string;
  customerId: string;
  customerName: string;
  customerAddressLines: string;
  customerPhone?: string | null;
  customerEmail?: string | null;
  supplierName: string;
  supplierAddressLines: string;
  contract: WorkContractLike;
  /** Účet zakázky (jobs/{id}) — po smlouvě, před výchozím účtem organizace. */
  jobBank?: JobBankLike | null;
  budget: JobBudgetBreakdown;
  userId: string;
  logoUrl?: string | null;
  orgBankAccounts?: OrgBankAccountRow[];
  legacyCompanyBankAccount?: string | null;
  supplierIco?: string | null;
  supplierDic?: string | null;
  customerIco?: string | null;
  customerDic?: string | null;
  overrideBankAccountId?: string | null;
  taxSupplyDate?: string | null;
}): Promise<{ invoiceId: string; invoiceNumber: string; pdfHtml: string }> {
  const gross = depositGrossKcFromContract(
    params.contract,
    params.budget.budgetGross
  );
  if (gross <= 0) {
    throw new Error("Nelze vystavit zálohovou fakturu — chybí částka zálohy ve smlouvě.");
  }

  const vatRate = normalizeVatRate(params.budget.vatRate);
  const { amountNet, vatAmount, amountGross } = splitGrossToNetVat(gross, vatRate);

  const issueDate = new Date().toISOString().slice(0, 10);
  const due = new Date();
  due.setDate(due.getDate() + 14);
  const dueDate = due.toISOString().slice(0, 10);
  const taxSupplyDate =
    (params.taxSupplyDate && params.taxSupplyDate.trim()) || issueDate;

  const invoiceNumber = await allocateNextDocumentNumber(
    params.firestore,
    params.companyId,
    "ZF"
  );
  const vs = resolveInvoiceVariableSymbol({
    contractNumber: params.contract.contractNumber,
    invoiceNumber,
  });

  const bankSnap = resolvePaymentAccount({
    bankAccounts: params.orgBankAccounts ?? [],
    overrideBankAccountId: params.overrideBankAccountId,
    contract: params.contract,
    job: params.jobBank ?? null,
    legacyCompanyBankLine: params.legacyCompanyBankAccount ?? null,
  });
  const bankText = formatBankBlockPlainLines(bankSnap, {
    variableSymbol: vs,
    amountGross,
    dueDate,
    currency: "CZK",
  });

  const recipient = resolveInvoiceRecipient({
    contractCustomerBlock: params.contract.client,
    fallbackCustomerName: params.customerName,
    customerAddressLines: params.customerAddressLines,
    customerPhone: params.customerPhone,
    customerEmail: params.customerEmail,
    customerIco: params.customerIco,
    customerDic: params.customerDic,
    supplierNameToAvoid: params.supplierName,
  });
  const customerParty = formatCustomerPartyLines(
    recipient.customerName,
    recipient.customerAddressLines,
    recipient.customerPhone,
    recipient.customerEmail,
    recipient.customerIco,
    recipient.customerDic
  );
  const supplierParty = formatSupplierPartyLines({
    companyName: params.supplierName,
    addressLines: params.supplierAddressLines || "",
    ico: params.supplierIco,
    dic: params.supplierDic,
  });

  const lineRow = singleLineFromGross({
    description: `Záloha dle smlouvy o dílo — zakázka ${params.jobName}`,
    amountNet,
    vatRate,
    vatAmount,
    amountGross,
  });
  const qr = buildInvoicePaymentQr({
    iban: bankSnap.iban,
    bankAccountNumber: bankSnap.bankAccountNumber,
    bankCode: bankSnap.bankCode,
    amountGross,
    variableSymbol: vs,
    message: paymentMessageForInvoice(invoiceNumber, params.jobName),
  });

  const html = buildAdvanceInvoiceHtml({
    logoUrl: params.logoUrl ?? null,
    title: "Zálohová faktura",
    supplierName: params.supplierName,
    supplierAddressText: supplierParty,
    customerName: recipient.customerName,
    customerAddressText: customerParty,
    invoiceNumber,
    issueDate,
    taxSupplyDate,
    dueDate,
    jobName: params.jobName,
    contractNumber: params.contract.contractNumber != null ? String(params.contract.contractNumber) : null,
    variableSymbol: vs,
    bankAccountText: bankText,
    paymentDueDate: dueDate,
    paymentQrUrl: qr?.warning ? null : qr?.qrUrl ?? null,
    paymentQrWarning: qr?.warning ?? null,
    items: [lineRow],
    amountNet,
    vatAmount,
    amountGross,
    primaryVatRateLabel: `${vatRate}`,
  });

  const invRef = doc(collection(params.firestore, "companies", params.companyId, "invoices"));
  const billingMirrorRef = doc(
    params.firestore,
    "companies",
    params.companyId,
    "jobs",
    params.jobId,
    "billingDocuments",
    invRef.id
  );

  await runTransaction(params.firestore, async (tx) => {
    tx.set(invRef, {
      type: JOB_INVOICE_TYPES.ADVANCE,
      organizationId: params.companyId,
      companyId: params.companyId,
      jobId: params.jobId,
      customerId: params.customerId,
      customerName: recipient.customerName,
      customerAddressLines: recipient.customerAddressLines,
      customerPhone: recipient.customerPhone,
      customerEmail: recipient.customerEmail,
      amountNet,
      vatAmount,
      amountGross,
      vatRate,
      amountType: "gross" as JobBudgetType,
      invoiceNumber,
      issueDate,
      taxSupplyDate,
      dueDate,
      source: "contract",
      sourceContractId: params.contract.id,
      contractNumber:
        params.contract.contractNumber != null
          ? String(params.contract.contractNumber)
          : null,
      variableSymbol: vs,
      bankAccountId: bankSnap.bankAccountId,
      bankAccountNumber: bankSnap.bankAccountNumber,
      bankCode: bankSnap.bankCode,
      iban: bankSnap.iban,
      swift: bankSnap.swift,
      supplierIco: params.supplierIco ?? null,
      supplierDic: params.supplierDic ?? null,
      customerIco: recipient.customerIco,
      customerDic: recipient.customerDic,
      /** Stav úhrady zálohové faktury */
      status: "unpaid",
      /** Dokument je vystavený (ne koncept) */
      issueStatus: "issued",
      paidGrossReceived: 0,
      ...withIssuedInvoicePdfHtml(html),
      items: itemsRowsForFirestore([lineRow]),
      totalAmount: amountGross,
      notes: "",
      createdAt: serverTimestamp(),
      createdBy: params.userId,
    });

    tx.set(billingMirrorRef, {
      companyId: params.companyId,
      jobId: params.jobId,
      invoiceId: invRef.id,
      kind: JOB_INVOICE_TYPES.ADVANCE,
      invoiceNumber,
      createdAt: serverTimestamp(),
      createdBy: params.userId,
    });
  });

  return { invoiceId: invRef.id, invoiceNumber, pdfHtml: html };
}

export async function createManualAdvanceInvoice(params: {
  firestore: Firestore;
  companyId: string;
  jobId: string;
  jobName: string;
  customerId: string;
  customerName: string;
  customerAddressLines: string;
  customerPhone?: string | null;
  customerEmail?: string | null;
  supplierName: string;
  supplierAddressLines: string;
  userId: string;
  logoUrl?: string | null;
  lines: ManualAdvanceLineInput[];
  /** Pro VS a banku — první smlouva u zakázky, pokud existuje */
  primaryWorkContract?: WorkContractLike | null;
  /** Účet zakázky (jobs/{id}). */
  jobBank?: JobBankLike | null;
  orgBankAccounts?: OrgBankAccountRow[];
  legacyCompanyBankAccount?: string | null;
  supplierIco?: string | null;
  supplierDic?: string | null;
  customerIco?: string | null;
  customerDic?: string | null;
  overrideBankAccountId?: string | null;
  taxSupplyDate?: string | null;
}): Promise<{ invoiceId: string; invoiceNumber: string; pdfHtml: string }> {
  const { rows, amountNet, vatAmount, amountGross } = computeManualAdvanceTotals(
    params.lines
  );
  if (rows.length === 0 || amountGross <= 0) {
    throw new Error("Přidejte alespoň jednu položku s kladnou částkou s DPH.");
  }
  const vatRateDoc = representativeVatRate(rows);

  const issuedAt = new Date();
  const issueDate = issuedAt.toISOString().slice(0, 10);
  const due = new Date();
  due.setDate(due.getDate() + 14);
  const dueDate = due.toISOString().slice(0, 10);
  const taxSupplyDate =
    (params.taxSupplyDate && params.taxSupplyDate.trim()) || issueDate;

  return runTransaction(params.firestore, async (tx) => {
    const invoiceNumber = await allocateDocumentNumberInTransaction(
      tx,
      params.firestore,
      params.companyId,
      "ZF",
      issuedAt.getFullYear()
    );
    const c = params.primaryWorkContract ?? null;
    const vs = resolveInvoiceVariableSymbol({
      contractNumber: c?.contractNumber,
      invoiceNumber,
    });
    const bankSnap = resolvePaymentAccount({
      bankAccounts: params.orgBankAccounts ?? [],
      overrideBankAccountId: params.overrideBankAccountId,
      contract: c,
      job: params.jobBank ?? null,
      legacyCompanyBankLine: params.legacyCompanyBankAccount ?? null,
    });
    const bankText = formatBankBlockPlainLines(bankSnap, {
      variableSymbol: vs,
      amountGross,
      dueDate,
      currency: "CZK",
    });

    const recipient = resolveInvoiceRecipient({
      contractCustomerBlock: c?.client,
      fallbackCustomerName: params.customerName,
      customerAddressLines: params.customerAddressLines,
      customerPhone: params.customerPhone,
      customerEmail: params.customerEmail,
      customerIco: params.customerIco,
      customerDic: params.customerDic,
      supplierNameToAvoid: params.supplierName,
    });
    const customerParty = formatCustomerPartyLines(
      recipient.customerName,
      recipient.customerAddressLines,
      recipient.customerPhone,
      recipient.customerEmail,
      recipient.customerIco,
      recipient.customerDic
    );
    const supplierParty = formatSupplierPartyLines({
      companyName: params.supplierName,
      addressLines: params.supplierAddressLines || "",
      ico: params.supplierIco,
      dic: params.supplierDic,
    });

    const allSameVat = rows.every((r) => r.vatRate === rows[0].vatRate);
    const qr = buildInvoicePaymentQr({
      iban: bankSnap.iban,
      bankAccountNumber: bankSnap.bankAccountNumber,
      bankCode: bankSnap.bankCode,
      amountGross,
      variableSymbol: vs,
      message: paymentMessageForInvoice(invoiceNumber, params.jobName),
    });

    const html = buildAdvanceInvoiceHtml({
      logoUrl: params.logoUrl ?? null,
      title: "Zálohová faktura",
      supplierName: params.supplierName,
      supplierAddressText: supplierParty,
      customerName: recipient.customerName,
      customerAddressText: customerParty,
      invoiceNumber,
      issueDate,
      taxSupplyDate,
      dueDate,
      jobName: params.jobName,
      contractNumber: c?.contractNumber != null ? String(c.contractNumber) : null,
      variableSymbol: vs,
      bankAccountText: bankText,
      paymentDueDate: dueDate,
      paymentQrUrl: qr?.warning ? null : qr?.qrUrl ?? null,
      paymentQrWarning: qr?.warning ?? null,
      items: rows,
      amountNet,
      vatAmount,
      amountGross,
      primaryVatRateLabel: allSameVat ? `${rows[0].vatRate}` : "smíšené",
      note: "Vlastní zálohová faktura.",
    });

    const invRef = doc(collection(params.firestore, "companies", params.companyId, "invoices"));
    const billingMirrorRef = doc(
      params.firestore,
      "companies",
      params.companyId,
      "jobs",
      params.jobId,
      "billingDocuments",
      invRef.id
    );

    tx.set(invRef, {
      type: JOB_INVOICE_TYPES.ADVANCE,
      organizationId: params.companyId,
      companyId: params.companyId,
      jobId: params.jobId,
      customerId: params.customerId,
      customerName: recipient.customerName,
      customerAddressLines: recipient.customerAddressLines,
      customerPhone: recipient.customerPhone,
      customerEmail: recipient.customerEmail,
      amountNet,
      vatAmount,
      amountGross,
      vatRate: vatRateDoc,
      amountType: "gross" as JobBudgetType,
      invoiceNumber,
      issueDate,
      taxSupplyDate,
      dueDate,
      source: "manual",
      variableSymbol: vs,
      status: "unpaid",
      issueStatus: "issued",
      paidGrossReceived: 0,
      ...withIssuedInvoicePdfHtml(html),
      items: itemsRowsForFirestore(rows),
      totalAmount: amountGross,
      notes: "",
      createdAt: serverTimestamp(),
      createdBy: params.userId,
      bankAccountId: bankSnap.bankAccountId,
      bankAccountNumber: bankSnap.bankAccountNumber,
      bankCode: bankSnap.bankCode,
      iban: bankSnap.iban,
      swift: bankSnap.swift,
      supplierIco: params.supplierIco ?? null,
      supplierDic: params.supplierDic ?? null,
      customerIco: recipient.customerIco,
      customerDic: recipient.customerDic,
      contractNumber:
        c?.contractNumber != null ? String(c.contractNumber) : null,
    });

    tx.set(billingMirrorRef, {
      companyId: params.companyId,
      jobId: params.jobId,
      invoiceId: invRef.id,
      kind: JOB_INVOICE_TYPES.ADVANCE,
      invoiceNumber,
      createdAt: serverTimestamp(),
      createdBy: params.userId,
    });
    return { invoiceId: invRef.id, invoiceNumber, pdfHtml: html };
  });
}

export async function updateAdvanceInvoiceItems(params: {
  firestore: Firestore;
  companyId: string;
  invoiceId: string;
  jobName: string;
  customerName: string;
  customerAddressLines: string;
  customerPhone?: string | null;
  customerEmail?: string | null;
  supplierName: string;
  supplierAddressLines: string;
  userId: string;
  logoUrl?: string | null;
  lines: ManualAdvanceLineInput[];
  issueDate?: string;
  dueDate?: string;
  taxSupplyDate?: string;
  variableSymbol?: string;
  supplierIco?: string | null;
  supplierDic?: string | null;
  customerIco?: string | null;
  customerDic?: string | null;
  orgBankAccounts?: OrgBankAccountRow[];
  bankAccountId?: string | null;
  legacyCompanyBankAccount?: string | null;
}): Promise<{ pdfHtml: string }> {
  const { rows, amountNet, vatAmount, amountGross } = computeManualAdvanceTotals(
    params.lines
  );
  if (rows.length === 0 || amountGross <= 0) {
    throw new Error("Přidejte alespoň jednu položku s kladnou částkou s DPH.");
  }
  const vatRateDoc = representativeVatRate(rows);
  const invRef = doc(
    params.firestore,
    "companies",
    params.companyId,
    "invoices",
    params.invoiceId
  );
  const snap = await getDoc(invRef);
  if (!snap.exists()) throw new Error("Doklad neexistuje.");
  const inv = snap.data() as {
    type?: string;
    invoiceNumber?: string;
    issueDate?: string;
    dueDate?: string;
    taxSupplyDate?: string;
    variableSymbol?: string;
    jobId?: string;
    sourceContractId?: string;
    contractNumber?: string | null;
    bankAccountId?: string | null;
    supplierIco?: string | null;
    supplierDic?: string | null;
    customerIco?: string | null;
    customerDic?: string | null;
  };
  if (inv.type !== JOB_INVOICE_TYPES.ADVANCE) {
    throw new Error("Upravit lze jen zálohovou fakturu.");
  }
  const invoiceNumber = String(inv.invoiceNumber ?? "");
  const issueDate = String(
    params.issueDate ?? inv.issueDate ?? new Date().toISOString().slice(0, 10)
  );
  const dueDate = String(params.dueDate ?? inv.dueDate ?? issueDate);
  const taxSupplyDate = String(
    params.taxSupplyDate ?? inv.taxSupplyDate ?? issueDate
  );
  const vsRaw =
    params.variableSymbol != null && String(params.variableSymbol).trim()
      ? String(params.variableSymbol).trim()
      : inv.variableSymbol && String(inv.variableSymbol).trim()
        ? String(inv.variableSymbol).trim()
        : variableSymbolFromInvoiceNumber(invoiceNumber);
  const vs = vsRaw;
  const allSameVat = rows.every((r) => r.vatRate === rows[0].vatRate);

  const supIco = params.supplierIco ?? inv.supplierIco ?? null;
  const supDic = params.supplierDic ?? inv.supplierDic ?? null;
  const custIco = params.customerIco ?? inv.customerIco ?? null;
  const custDic = params.customerDic ?? inv.customerDic ?? null;

  const jobIdStr = String(inv.jobId ?? "").trim();
  let contractBank: { bankAccountId: string | null; bankAccountNumber: string | null } | null =
    null;
  let jobBankSnap: { bankAccountId: string | null; bankAccountNumber: string | null } | null =
    null;
  if (jobIdStr) {
    jobBankSnap = await loadJobBankSnapshot(
      params.firestore,
      params.companyId,
      jobIdStr
    );
    const sc = String(inv.sourceContractId ?? "").trim();
    if (sc) {
      contractBank = await loadWorkContractBankSnapshot(
        params.firestore,
        params.companyId,
        jobIdStr,
        sc
      );
    }
  }
  const bankSnap = resolvePaymentAccount({
    bankAccounts: params.orgBankAccounts ?? [],
    overrideBankAccountId:
      params.bankAccountId !== undefined ? params.bankAccountId : inv.bankAccountId,
    contract: contractBank,
    job: jobBankSnap,
    legacyCompanyBankLine: params.legacyCompanyBankAccount ?? null,
  });
  const bankText = formatBankBlockPlainLines(bankSnap, {
    variableSymbol: vs,
    amountGross,
    dueDate,
    currency: "CZK",
  });

  const supplierParty = formatSupplierPartyLines({
    companyName: params.supplierName,
    addressLines: params.supplierAddressLines || "",
    ico: supIco,
    dic: supDic,
  });
  const recipient = resolveInvoiceRecipient({
    fallbackCustomerName: params.customerName,
    customerAddressLines: params.customerAddressLines,
    customerPhone: params.customerPhone,
    customerEmail: params.customerEmail,
    customerIco: custIco,
    customerDic: custDic,
    supplierNameToAvoid: params.supplierName,
  });
  const customerParty = formatCustomerPartyLines(
    recipient.customerName,
    recipient.customerAddressLines,
    recipient.customerPhone,
    recipient.customerEmail,
    recipient.customerIco,
    recipient.customerDic
  );
  const qr = buildInvoicePaymentQr({
    iban: bankSnap.iban,
    bankAccountNumber: bankSnap.bankAccountNumber,
    bankCode: bankSnap.bankCode,
    amountGross,
    variableSymbol: vs,
    message: paymentMessageForInvoice(invoiceNumber, params.jobName),
  });

  const html = buildAdvanceInvoiceHtml({
    logoUrl: params.logoUrl ?? null,
    title: "Zálohová faktura",
    supplierName: params.supplierName,
    supplierAddressText: supplierParty,
    customerName: recipient.customerName,
    customerAddressText: customerParty,
    invoiceNumber,
    issueDate,
    taxSupplyDate,
    dueDate,
    jobName: params.jobName,
    contractNumber:
      inv.contractNumber != null && String(inv.contractNumber).trim()
        ? String(inv.contractNumber).trim()
        : null,
    variableSymbol: vs,
    bankAccountText: bankText,
    paymentDueDate: dueDate,
    paymentQrUrl: qr?.warning ? null : qr?.qrUrl ?? null,
    paymentQrWarning: qr?.warning ?? null,
    items: rows,
    amountNet,
    vatAmount,
    amountGross,
    primaryVatRateLabel: allSameVat ? `${rows[0].vatRate}` : "smíšené",
    note: "Doklad slouží jako zálohová faktura dle smlouvy o dílo.",
  });

  await updateDoc(invRef, {
    amountNet,
    vatAmount,
    amountGross,
    vatRate: vatRateDoc,
    totalAmount: amountGross,
    ...withIssuedInvoicePdfHtml(html),
    items: itemsRowsForFirestore(rows),
    variableSymbol: vs,
    issueDate,
    dueDate,
    taxSupplyDate,
    customerName: recipient.customerName,
    customerAddressLines: recipient.customerAddressLines,
    customerPhone: recipient.customerPhone,
    customerEmail: recipient.customerEmail,
    supplierIco: supIco,
    supplierDic: supDic,
    customerIco: recipient.customerIco,
    customerDic: recipient.customerDic,
    bankAccountId: bankSnap.bankAccountId,
    bankAccountNumber: bankSnap.bankAccountNumber,
    bankCode: bankSnap.bankCode,
    iban: bankSnap.iban,
    swift: bankSnap.swift,
    updatedAt: serverTimestamp(),
    updatedBy: params.userId,
  });

  return { pdfHtml: html };
}

export async function createTaxReceiptForAdvancePayment(params: {
  firestore: Firestore;
  companyId: string;
  jobId: string;
  jobName: string;
  jobDisplayName: string;
  customerId: string;
  customerName: string;
  customerAddressLines: string;
  customerPhone?: string | null;
  customerEmail?: string | null;
  supplierName: string;
  supplierAddressLines: string;
  advanceInvoiceId: string;
  advanceInvoiceNumber: string;
  advanceAmountGross: number;
  /** Uhrazená částka s DPH (≤ zbývá na záloze). */
  paidGrossInput: number;
  paymentDate: string;
  variableSymbol?: string;
  note?: string;
  vatRate: VatRatePercent;
  userId: string;
  logoUrl?: string | null;
  orgBankAccounts?: OrgBankAccountRow[];
  legacyCompanyBankAccount?: string | null;
  supplierIco?: string | null;
  supplierDic?: string | null;
  customerIco?: string | null;
  customerDic?: string | null;
  overrideBankAccountId?: string | null;
  /** Datum vystavení daňového dokladu — výchozí datum platby */
  issueDate?: string | null;
  /** Zdanitelné plnění — výchozí datum platby */
  taxSupplyDate?: string | null;
}): Promise<{ receiptId: string; documentNumber: string; pdfHtml: string }> {
  const paidGross = roundMoney2(params.paidGrossInput);
  if (paidGross <= 0) throw new Error("Zadejte kladnou uhrazenou částku.");

  const already = await sumTaxReceiptsPaidGrossForAdvance(
    params.firestore,
    params.companyId,
    params.advanceInvoiceId
  );
  const remaining = roundMoney2(params.advanceAmountGross - already);
  if (paidGross > remaining + 0.01) {
    throw new Error(
      `Částka přesahuje zbývající zálohu (${remaining.toLocaleString("cs-CZ")} Kč s DPH).`
    );
  }

  const { amountNet, vatAmount, amountGross } = splitGrossToNetVat(
    paidGross,
    params.vatRate
  );

  const advanceRefPre = doc(
    params.firestore,
    "companies",
    params.companyId,
    "invoices",
    params.advanceInvoiceId
  );
  const advanceSnapPre = await getDoc(advanceRefPre);
  const advPre = advanceSnapPre.exists()
    ? (advanceSnapPre.data() as {
        contractNumber?: string | null;
        bankAccountId?: string | null;
        sourceContractId?: string | null;
      })
    : {};

  const documentNumber = await allocateNextDocumentNumber(
    params.firestore,
    params.companyId,
    "DD"
  );
  const vsResolved = resolveInvoiceVariableSymbol({
    contractNumber: advPre.contractNumber,
    invoiceNumber: documentNumber,
  });
  const vs =
    (params.variableSymbol && params.variableSymbol.trim()) || vsResolved;

  const issueDate =
    (params.issueDate && params.issueDate.trim()) || params.paymentDate;
  const taxSupplyDate =
    (params.taxSupplyDate && params.taxSupplyDate.trim()) || params.paymentDate;

  const contractSnapPre = await loadWorkContractBankSnapshot(
    params.firestore,
    params.companyId,
    params.jobId,
    advPre.sourceContractId
  );
  const jobSnapPre = await loadJobBankSnapshot(
    params.firestore,
    params.companyId,
    params.jobId
  );
  const parentAdvBankId =
    advPre.bankAccountId != null ? String(advPre.bankAccountId).trim() : null;
  const bankSnap = resolvePaymentAccount({
    bankAccounts: params.orgBankAccounts ?? [],
    overrideBankAccountId: params.overrideBankAccountId ?? null,
    contract: contractSnapPre,
    job: jobSnapPre,
    parentDocumentBankAccountId: parentAdvBankId,
    legacyCompanyBankLine: params.legacyCompanyBankAccount ?? null,
  });
  const bankText = formatBankBlockPlainLines(bankSnap, {
    variableSymbol: vs,
    amountGross,
    dueDate: params.paymentDate,
    currency: "CZK",
  });

  const recipient = resolveInvoiceRecipient({
    fallbackCustomerName: params.customerName,
    customerAddressLines: params.customerAddressLines,
    customerPhone: params.customerPhone,
    customerEmail: params.customerEmail,
    customerIco: params.customerIco,
    customerDic: params.customerDic,
    supplierNameToAvoid: params.supplierName,
  });
  const customerParty = formatCustomerPartyLines(
    recipient.customerName,
    recipient.customerAddressLines,
    recipient.customerPhone,
    recipient.customerEmail,
    recipient.customerIco,
    recipient.customerDic
  );
  const supplierParty = formatSupplierPartyLines({
    companyName: params.supplierName,
    addressLines: params.supplierAddressLines || "",
    ico: params.supplierIco,
    dic: params.supplierDic,
  });

  const qr = buildInvoicePaymentQr({
    iban: bankSnap.iban,
    bankAccountNumber: bankSnap.bankAccountNumber,
    bankCode: bankSnap.bankCode,
    amountGross,
    variableSymbol: vs,
    message: paymentMessageForInvoice(documentNumber, params.jobName),
  });
  const html = buildTaxReceiptHtml({
    logoUrl: params.logoUrl ?? null,
    supplierName: params.supplierName,
    supplierAddressText: supplierParty,
    customerName: recipient.customerName,
    customerAddressText: customerParty,
    documentNumber,
    issueDate,
    taxSupplyDate,
    paymentDate: params.paymentDate,
    relatedInvoiceNumber: params.advanceInvoiceNumber,
    jobName: params.jobName,
    amountNet,
    vatRate: params.vatRate,
    vatAmount,
    amountGross,
    variableSymbol: vs,
    bankAccountText: bankText,
    paymentQrUrl: qr?.warning ? null : qr?.qrUrl ?? null,
    paymentQrWarning: qr?.warning ?? null,
    note: params.note,
  });

  const receiptRef = doc(
    collection(params.firestore, "companies", params.companyId, "invoices")
  );
  const financeRef = doc(
    collection(params.firestore, "companies", params.companyId, "finance")
  );
  const jobRef = doc(
    params.firestore,
    "companies",
    params.companyId,
    "jobs",
    params.jobId
  );
  const advanceRef = doc(
    params.firestore,
    "companies",
    params.companyId,
    "invoices",
    params.advanceInvoiceId
  );
  const billingMirrorRef = doc(
    params.firestore,
    "companies",
    params.companyId,
    "jobs",
    params.jobId,
    "billingDocuments",
    receiptRef.id
  );

  await runTransaction(params.firestore, async (tx) => {
    const advSnap = await tx.get(advanceRef);
    if (!advSnap.exists()) throw new Error("Zálohová faktura neexistuje.");
    const adv = advSnap.data() as {
      type?: string;
      amountGross?: number;
      paidGrossReceived?: number;
    };
    if (adv.type !== JOB_INVOICE_TYPES.ADVANCE) {
      throw new Error("Neplatný typ dokladu.");
    }
    const advGross = Number(adv.amountGross) || 0;
    const prevPaid = Number(adv.paidGrossReceived) || 0;
    const newTotal = roundMoney2(prevPaid + paidGross);
    if (newTotal > advGross + 0.01) {
      throw new Error("Součet úhrad překračuje zálohovou fakturu.");
    }

    const jobSnap = await tx.get(jobRef);
    if (!jobSnap.exists()) throw new Error("Zakázka neexistuje.");

    tx.set(receiptRef, {
      type: JOB_INVOICE_TYPES.TAX_RECEIPT,
      organizationId: params.companyId,
      companyId: params.companyId,
      jobId: params.jobId,
      relatedInvoiceId: params.advanceInvoiceId,
      customerId: params.customerId,
      customerName: recipient.customerName,
      customerAddressLines: recipient.customerAddressLines,
      customerPhone: recipient.customerPhone,
      customerEmail: recipient.customerEmail,
      paidAmount: amountGross,
      issueDate,
      taxSupplyDate,
      paymentDate: params.paymentDate,
      vatRate: params.vatRate,
      amountNet,
      vatAmount,
      amountGross,
      documentNumber,
      status: "paid",
      variableSymbol: vs,
      note: params.note ?? "",
      ...withIssuedInvoicePdfHtml(html),
      bankAccountId: bankSnap.bankAccountId,
      bankAccountNumber: bankSnap.bankAccountNumber,
      bankCode: bankSnap.bankCode,
      iban: bankSnap.iban,
      swift: bankSnap.swift,
      supplierIco: params.supplierIco ?? null,
      supplierDic: params.supplierDic ?? null,
      customerIco: recipient.customerIco,
      customerDic: recipient.customerDic,
      customerSnapshot: snapshotFromInvoiceRecord({
        customerId: params.customerId,
        customerName: recipient.customerName,
        customerAddressLines: recipient.customerAddressLines,
        customerPhone: recipient.customerPhone,
        customerEmail: recipient.customerEmail,
        customerIco: recipient.customerIco,
        customerDic: recipient.customerDic,
      }),
      createdAt: serverTimestamp(),
      createdBy: params.userId,
    });

    tx.update(jobRef, {
      paidAmountNet: increment(amountNet),
      paidAmountGross: increment(amountGross),
    });

    const nextPaid = newTotal;
    const status =
      nextPaid >= advGross - 0.01 ? "paid" : "partially_paid";

    tx.update(advanceRef, {
      paidGrossReceived: nextPaid,
      status,
      updatedAt: serverTimestamp(),
    });

    tx.set(financeRef, {
      type: "revenue",
      amount: amountGross,
      amountNet,
      amountGross,
      vatRate: params.vatRate,
      vatAmount,
      date: params.paymentDate,
      description: `Přijatá platba — ${documentNumber} (${params.jobDisplayName})`,
      jobId: params.jobId,
      source: "job_tax_receipt_payment",
      invoiceId: receiptRef.id,
      relatedAdvanceInvoiceId: params.advanceInvoiceId,
      jobName: params.jobDisplayName.trim(),
      createdAt: serverTimestamp(),
      createdBy: params.userId,
    });

    tx.set(billingMirrorRef, {
      companyId: params.companyId,
      jobId: params.jobId,
      invoiceId: receiptRef.id,
      relatedInvoiceId: params.advanceInvoiceId,
      kind: JOB_INVOICE_TYPES.TAX_RECEIPT,
      documentNumber,
      createdAt: serverTimestamp(),
      createdBy: params.userId,
    });
  });

  return { receiptId: receiptRef.id, documentNumber, pdfHtml: html };
}

export type SettlementAdvanceLine = {
  invoiceId: string;
  invoiceNumber: string;
  paidGross: number;
};

/**
 * Vyúčtování: celková cena zakázky mínus zálohy.
 * Zálohy primárně ze zálohových faktur (uhrazená část). Bez duplicity se smlouvou.
 */
export function computeSettlementAmounts(params: {
  budgetGross: number | null;
  advanceInvoices: Array<{
    id: string;
    type?: string;
    invoiceNumber?: string;
    paidGrossReceived?: unknown;
    amountGross?: unknown;
    amountNet?: unknown;
    vatAmount?: unknown;
    vatRate?: unknown;
  }>;
  /** Použije se jen pokud u zakázky není žádná zálohová faktura. */
  contractFallback: WorkContractLike | null;
  job?: Record<string, unknown> | null;
  jobBudget?: JobBudgetBreakdown | null;
  workBudgetItems?: JobWorkBudgetItemDoc[];
  workBudgetAdvances?: JobWorkBudgetAdvanceDoc[];
  allJobInvoices?: Array<Record<string, unknown> & { id: string }>;
}): {
  totalContractGross: number;
  totalAdvancePaid: number;
  advanceSource: "invoices" | "contract" | "mixed" | "none";
  amountToPay: number;
  relatedAdvanceInvoiceIds: string[];
  advanceLines: SettlementAdvanceLine[];
  advanceRowsForHtml: SettlementAdvanceRow[];
  /** Plný výpočet včetně víceprací a kontrol (pokud k dispozici). */
  computation?: JobSettlementComputation;
  validationWarnings: string[];
  validationErrors: string[];
} {
  const jobBudget =
    params.jobBudget ??
    (params.budgetGross != null && params.budgetGross > 0
      ? ({
          vatRate: 21,
          budgetNet: 0,
          budgetVat: 0,
          budgetGross: params.budgetGross,
          budgetInput: params.budgetGross,
          budgetType: "gross",
        } as JobBudgetBreakdown)
      : null);

  const useUnified =
    params.workBudgetItems != null ||
    params.job != null ||
    params.jobBudget != null ||
    (params.allJobInvoices != null && params.allJobInvoices.length > 0);

  if (useUnified && jobBudget) {
    const computation = computeJobSettlement({
      job: params.job,
      jobBudget,
      workBudgetItems: params.workBudgetItems,
      workBudgetAdvances: params.workBudgetAdvances,
      advanceInvoices: params.advanceInvoices,
      allJobInvoices: params.allJobInvoices,
      contractFallback: params.contractFallback,
    });
    const advanceSource =
      computation.advanceSource === "mixed"
        ? "invoices"
        : computation.advanceSource;
    return {
      totalContractGross: computation.totalContractGross,
      totalAdvancePaid: computation.totalAdvancePaid,
      advanceSource,
      amountToPay: computation.amountToPay,
      relatedAdvanceInvoiceIds: computation.relatedAdvanceInvoiceIds,
      advanceLines: computation.advanceLines.map((l) => ({
        invoiceId: l.id,
        invoiceNumber: l.label,
        paidGross: l.paidGross,
      })),
      advanceRowsForHtml: computation.advanceRowsForHtml,
      computation,
      validationWarnings: computation.validationWarnings,
      validationErrors: computation.validationErrors,
    };
  }

  const totalContractGross =
    params.budgetGross != null && Number.isFinite(params.budgetGross)
      ? roundMoney2(params.budgetGross)
      : 0;

  const advances = params.advanceInvoices.filter(
    (x) => x.type === JOB_INVOICE_TYPES.ADVANCE
  );

  const advanceLines: SettlementAdvanceLine[] = [];
  const advanceRowsForHtml: SettlementAdvanceRow[] = [];
  let totalAdvancePaid = 0;
  let advanceSource: "invoices" | "contract" | "none" = "none";

  if (advances.length > 0) {
    advanceSource = "invoices";
    for (const a of advances) {
      const cap = roundMoney2(Number(a.amountGross) || 0);
      const paidRaw = roundMoney2(Number(a.paidGrossReceived) || 0);
      const paid = cap > 0 ? Math.min(paidRaw, cap) : paidRaw;
      totalAdvancePaid = roundMoney2(totalAdvancePaid + paid);
      advanceLines.push({
        invoiceId: a.id,
        invoiceNumber: String(a.invoiceNumber ?? ""),
        paidGross: paid,
      });
      if (paid > 0) {
        advanceRowsForHtml.push({
          label: `Uhrazená záloha — ${String(a.invoiceNumber ?? a.id)}`,
          amountGross: paid,
        });
      }
    }
  } else if (
    params.contractFallback &&
    params.budgetGross != null &&
    params.budgetGross > 0
  ) {
    const dep = depositGrossKcFromContract(
      params.contractFallback,
      params.budgetGross
    );
    if (dep > 0) {
      advanceSource = "contract";
      totalAdvancePaid = roundMoney2(dep);
      advanceRowsForHtml.push({
        label: "Záloha dle smlouvy o dílo (bez vystavené zálohové faktury)",
        amountGross: dep,
      });
    }
  }

  const amountToPay = Math.max(
    0,
    roundMoney2(totalContractGross - totalAdvancePaid)
  );

  return {
    totalContractGross,
    totalAdvancePaid,
    advanceSource,
    amountToPay,
    relatedAdvanceInvoiceIds: advances.map((a) => a.id),
    advanceLines,
    advanceRowsForHtml,
    validationWarnings: [],
    validationErrors: [],
  };
}

export async function hasFinalSettlementInvoiceForJob(
  firestore: Firestore,
  companyId: string,
  jobId: string
): Promise<boolean> {
  const q = query(
    collection(firestore, "companies", companyId, "invoices"),
    where("jobId", "==", jobId),
    limit(80)
  );
  const snap = await getDocs(q);
  for (const d of snap.docs) {
    const x = d.data() as { type?: string; isDeleted?: unknown };
    if (!isActiveFirestoreDoc(x)) continue;
    if (x.type === JOB_INVOICE_TYPES.FINAL_INVOICE) return true;
  }
  return false;
}

function buildSettlementBreakdownHtml(
  computation: JobSettlementComputation
): string {
  const cv = computation.currentValue;
  const row = (label: string, t: { net: number; vat: number; gross: number }) =>
    `<tr><td>${label}</td><td class="num">${fmtSettlementKc(t.net)}</td><td class="num">${fmtSettlementKc(t.vat)}</td><td class="num">${fmtSettlementKc(t.gross)}</td></tr>`;
  return `<table class="items">
  <thead><tr><th>Skladba ceny zakázky</th><th class="num">bez DPH</th><th class="num">DPH</th><th class="num">s DPH</th></tr></thead>
  <tbody>
  ${row("Původní rozpočet / smluvní základ", cv.contractBase)}
  ${cv.extraWorkApproved.gross > 0 ? row("Schválené vícepráce", cv.extraWorkApproved) : ""}
  ${cv.deductions.gross > 0 ? row("Odpočty a méněpráce", { net: -cv.deductions.net, vat: -cv.deductions.vat, gross: -cv.deductions.gross }) : ""}
  ${row("Aktuální hodnota zakázky", cv.current)}
  </tbody></table>`;
}

function fmtSettlementKc(n: number): string {
  return `${roundMoney2(n).toLocaleString("cs-CZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Kč`;
}

export async function createFinalSettlementInvoice(params: {
  firestore: Firestore;
  companyId: string;
  jobId: string;
  jobName: string;
  job?: Record<string, unknown> | null;
  customerId: string;
  customerName: string;
  customerAddressLines: string;
  customerPhone?: string | null;
  customerEmail?: string | null;
  supplierName: string;
  supplierAddressLines: string;
  logoUrl?: string | null;
  budget: JobBudgetBreakdown;
  advanceInvoices: Array<{
    id: string;
    type?: string;
    invoiceNumber?: string;
    paidGrossReceived?: unknown;
    amountGross?: unknown;
    amountNet?: unknown;
    vatAmount?: unknown;
    vatRate?: unknown;
  }>;
  workBudgetItems?: JobWorkBudgetItemDoc[];
  workBudgetAdvances?: JobWorkBudgetAdvanceDoc[];
  allJobInvoices?: Array<Record<string, unknown> & { id: string }>;
  workContractsForJob: WorkContractLike[];
  /** Účet zakázky (jobs/{id}). */
  jobBank?: JobBankLike | null;
  userId: string;
  notes?: string;
  sourceContractId?: string | null;
  orgBankAccounts?: OrgBankAccountRow[];
  legacyCompanyBankAccount?: string | null;
  supplierIco?: string | null;
  supplierDic?: string | null;
  customerIco?: string | null;
  customerDic?: string | null;
  overrideBankAccountId?: string | null;
  taxSupplyDate?: string | null;
}): Promise<{ invoiceId: string; invoiceNumber: string; pdfHtml: string }> {
  const dup = await hasFinalSettlementInvoiceForJob(
    params.firestore,
    params.companyId,
    params.jobId
  );
  if (dup) {
    throw new Error("Pro tuto zakázku již existuje vyúčtovací faktura.");
  }

  const primaryContract =
    selectPrimaryWorkContractForBilling(
      params.workContractsForJob,
      params.budget.budgetGross
    ) ?? params.workContractsForJob[0] ?? null;

  const settlement = computeSettlementAmounts({
    budgetGross: params.budget.budgetGross,
    jobBudget: params.budget,
    job: params.job,
    workBudgetItems: params.workBudgetItems,
    workBudgetAdvances: params.workBudgetAdvances,
    allJobInvoices: params.allJobInvoices,
    advanceInvoices: params.advanceInvoices,
    contractFallback:
      params.advanceInvoices.some((i) => i.type === JOB_INVOICE_TYPES.ADVANCE)
        ? null
        : primaryContract,
  });

  if (settlement.computation) {
    assertSettlementCanBeIssued(settlement.computation);
  } else if (settlement.validationErrors.length > 0) {
    throw new Error(settlement.validationErrors.join(" "));
  }

  const comp = settlement.computation;
  const vatRegime = comp?.vatRegime ?? JOB_VAT_REGIME.STANDARD;
  const vatRate =
    vatRegime === JOB_VAT_REGIME.REVERSE_CHARGE || vatRegime === JOB_VAT_REGIME.EXEMPT
      ? 0
      : normalizeVatRate(params.budget.vatRate);

  const amountNet = comp ? comp.amountToPayNet : splitGrossToNetVat(settlement.amountToPay, vatRate).amountNet;
  const vatAmount = comp ? comp.amountToPayVat : splitGrossToNetVat(settlement.amountToPay, vatRate).vatAmount;
  const amountGross = roundMoney2(settlement.amountToPay);

  const invoiceItems: InvoiceLineRow[] =
    settlement.amountToPay <= 0
      ? [
          singleLineFromGross({
            description: `Vyúčtování zakázky ${params.jobName} — doplatek 0 Kč`,
            amountNet: 0,
            vatRate,
            vatAmount: 0,
            amountGross: 0,
          }),
        ]
      : [
          singleLineFromGross({
            description: `Doplatek za zakázku ${params.jobName} (po odečtení záloh)`,
            amountNet,
            vatRate,
            vatAmount,
            amountGross,
          }),
        ];

  const settlementNoteParts = [
    params.notes?.trim(),
    vatRegime === JOB_VAT_REGIME.REVERSE_CHARGE ? REVERSE_CHARGE_INVOICE_NOTE_CS : null,
    comp?.alreadyInvoicedGross
      ? `Již vyfakturováno z položkového rozpočtu: ${comp.alreadyInvoicedGross.toLocaleString("cs-CZ")} Kč s DPH.`
      : null,
  ].filter(Boolean);
  const settlementNote = settlementNoteParts.join("\n\n") || undefined;

  const issueDate = new Date().toISOString().slice(0, 10);
  const due = new Date();
  due.setDate(due.getDate() + 14);
  const dueDate = due.toISOString().slice(0, 10);
  const taxSupplyDate =
    (params.taxSupplyDate && params.taxSupplyDate.trim()) || issueDate;

  const invoiceNumber = await allocateNextDocumentNumber(
    params.firestore,
    params.companyId,
    "FV"
  );
  const vs = resolveInvoiceVariableSymbol({
    contractNumber: primaryContract?.contractNumber,
    invoiceNumber,
  });

  const bankSnap = resolvePaymentAccount({
    bankAccounts: params.orgBankAccounts ?? [],
    overrideBankAccountId: params.overrideBankAccountId,
    contract: primaryContract,
    job: params.jobBank ?? null,
    legacyCompanyBankLine: params.legacyCompanyBankAccount ?? null,
  });
  const bankText = formatBankBlockPlainLines(bankSnap, {
    variableSymbol: vs,
    amountGross,
    dueDate,
    currency: "CZK",
  });

  const recipient = resolveInvoiceRecipient({
    contractCustomerBlock: primaryContract?.client,
    fallbackCustomerName: params.customerName,
    customerAddressLines: params.customerAddressLines,
    customerPhone: params.customerPhone,
    customerEmail: params.customerEmail,
    customerIco: params.customerIco,
    customerDic: params.customerDic,
    supplierNameToAvoid: params.supplierName,
  });
  const customerParty = formatCustomerPartyLines(
    recipient.customerName,
    recipient.customerAddressLines,
    recipient.customerPhone,
    recipient.customerEmail,
    recipient.customerIco,
    recipient.customerDic
  );
  const supplierParty = formatSupplierPartyLines({
    companyName: params.supplierName,
    addressLines: params.supplierAddressLines || "",
    ico: params.supplierIco,
    dic: params.supplierDic,
  });

  const qr = buildInvoicePaymentQr({
    iban: bankSnap.iban,
    bankAccountNumber: bankSnap.bankAccountNumber,
    bankCode: bankSnap.bankCode,
    amountGross,
    variableSymbol: vs,
    message: paymentMessageForInvoice(invoiceNumber, params.jobName),
  });
  const html = buildFinalSettlementInvoiceHtml({
    logoUrl: params.logoUrl ?? null,
    supplierName: params.supplierName,
    supplierAddressText: supplierParty,
    customerName: recipient.customerName,
    customerAddressText: customerParty,
    invoiceNumber,
    issueDate,
    taxSupplyDate,
    dueDate,
    jobName: params.jobName,
    contractNumber:
      primaryContract?.contractNumber != null
        ? String(primaryContract.contractNumber)
        : null,
    variableSymbol: vs,
    bankAccountText: bankText,
    paymentDueDate: dueDate,
    paymentQrUrl: qr?.warning ? null : qr?.qrUrl ?? null,
    paymentQrWarning: qr?.warning ?? null,
    totalContractGross: settlement.totalContractGross,
    contractBreakdownHtml: comp ? buildSettlementBreakdownHtml(comp) : undefined,
    advanceRows:
      settlement.advanceRowsForHtml.length > 0
        ? settlement.advanceRowsForHtml
        : [{ label: "Žádná uhrazená záloha", amountGross: 0 }],
    totalAdvancePaid: settlement.totalAdvancePaid,
    items: invoiceItems,
    amountNet,
    vatAmount,
    amountGross,
    primaryVatRateLabel:
      vatRegime === JOB_VAT_REGIME.REVERSE_CHARGE
        ? "přenesená daňová povinnost"
        : vatRegime === JOB_VAT_REGIME.EXEMPT
          ? "osvobozeno"
          : `${vatRate}`,
    vatRegimeNote:
      vatRegime === JOB_VAT_REGIME.REVERSE_CHARGE
        ? REVERSE_CHARGE_INVOICE_NOTE_CS
        : undefined,
    note: settlementNote,
  });

  const invRef = doc(collection(params.firestore, "companies", params.companyId, "invoices"));
  const billingMirrorRef = doc(
    params.firestore,
    "companies",
    params.companyId,
    "jobs",
    params.jobId,
    "billingDocuments",
    invRef.id
  );

  await runTransaction(params.firestore, async (tx) => {
    tx.set(invRef, {
      type: JOB_INVOICE_TYPES.FINAL_INVOICE,
      invoiceSubtype: INVOICE_SUBTYPE_SETTLEMENT,
      organizationId: params.companyId,
      companyId: params.companyId,
      jobId: params.jobId,
      customerId: params.customerId,
      customerName: recipient.customerName,
      customerAddressLines: recipient.customerAddressLines,
      customerPhone: recipient.customerPhone,
      customerEmail: recipient.customerEmail,
      amountNet,
      vatAmount,
      amountGross,
      vatRate,
      amountType: "gross" as JobBudgetType,
      invoiceNumber,
      issueDate,
      taxSupplyDate,
      dueDate,
      totalContractAmount: settlement.totalContractGross,
      totalAdvancePaid: settlement.totalAdvancePaid,
      amountToPay: settlement.amountToPay,
      settlementValidationWarnings: settlement.validationWarnings,
      vatRegime,
      advanceSource: settlement.advanceSource,
      relatedAdvanceInvoiceIds: settlement.relatedAdvanceInvoiceIds,
      sourceContractId: params.sourceContractId ?? primaryContract?.id ?? null,
      variableSymbol: vs,
      bankAccountId: bankSnap.bankAccountId,
      bankAccountNumber: bankSnap.bankAccountNumber,
      bankCode: bankSnap.bankCode,
      iban: bankSnap.iban,
      swift: bankSnap.swift,
      supplierIco: params.supplierIco ?? null,
      supplierDic: params.supplierDic ?? null,
      customerIco: recipient.customerIco,
      customerDic: recipient.customerDic,
      status: settlement.amountToPay <= 0 ? "paid" : "unpaid",
      issueStatus: "issued",
      ...withIssuedInvoicePdfHtml(html),
      items: itemsRowsForFirestore(invoiceItems),
      totalAmount: amountGross,
      notes: settlementNote ?? params.notes ?? "",
      createdAt: serverTimestamp(),
      createdBy: params.userId,
    });

    tx.set(billingMirrorRef, {
      companyId: params.companyId,
      jobId: params.jobId,
      invoiceId: invRef.id,
      kind: JOB_INVOICE_TYPES.FINAL_INVOICE,
      invoiceNumber,
      createdAt: serverTimestamp(),
      createdBy: params.userId,
    });
  });

  return { invoiceId: invRef.id, invoiceNumber, pdfHtml: html };
}

export async function updateFinalSettlementInvoice(params: {
  firestore: Firestore;
  companyId: string;
  invoiceId: string;
  jobName: string;
  customerName: string;
  customerAddressLines: string;
  customerPhone?: string | null;
  customerEmail?: string | null;
  supplierName: string;
  supplierAddressLines: string;
  userId: string;
  logoUrl?: string | null;
  lines: ManualAdvanceLineInput[];
  totalContractGross: number;
  totalAdvancePaid: number;
  notes?: string;
  issueDate?: string;
  dueDate?: string;
  taxSupplyDate?: string;
  variableSymbol?: string;
  contractNumber?: string | null;
  supplierIco?: string | null;
  supplierDic?: string | null;
  customerIco?: string | null;
  customerDic?: string | null;
  orgBankAccounts?: OrgBankAccountRow[];
  bankAccountId?: string | null;
  legacyCompanyBankAccount?: string | null;
}): Promise<{ pdfHtml: string }> {
  const { rows, amountNet, vatAmount, amountGross } = computeManualAdvanceTotals(
    params.lines
  );
  const invRef = doc(
    params.firestore,
    "companies",
    params.companyId,
    "invoices",
    params.invoiceId
  );
  const snap = await getDoc(invRef);
  if (!snap.exists()) throw new Error("Doklad neexistuje.");
  const inv = snap.data() as {
    type?: string;
    invoiceNumber?: string;
    issueDate?: string;
    dueDate?: string;
    taxSupplyDate?: string;
    variableSymbol?: string;
    jobId?: string;
    sourceContractId?: string | null;
    bankAccountId?: string | null;
    supplierIco?: string | null;
    supplierDic?: string | null;
    customerIco?: string | null;
    customerDic?: string | null;
  };
  if (inv.type !== JOB_INVOICE_TYPES.FINAL_INVOICE) {
    throw new Error("Upravit lze jen vyúčtovací fakturu.");
  }
  const invoiceNumber = String(inv.invoiceNumber ?? "");
  const issueDate = String(
    params.issueDate ?? inv.issueDate ?? new Date().toISOString().slice(0, 10)
  );
  const dueDate = String(params.dueDate ?? inv.dueDate ?? issueDate);
  const taxSupplyDate = String(
    params.taxSupplyDate ?? inv.taxSupplyDate ?? issueDate
  );
  const vs =
    params.variableSymbol != null && String(params.variableSymbol).trim()
      ? String(params.variableSymbol).trim()
      : inv.variableSymbol && String(inv.variableSymbol).trim()
        ? String(inv.variableSymbol).trim()
        : variableSymbolFromInvoiceNumber(invoiceNumber);
  const vatRateDoc = representativeVatRate(rows);
  const allSameVat = rows.every((r) => r.vatRate === rows[0].vatRate);

  const supIco = params.supplierIco ?? inv.supplierIco ?? null;
  const supDic = params.supplierDic ?? inv.supplierDic ?? null;
  const custIco = params.customerIco ?? inv.customerIco ?? null;
  const custDic = params.customerDic ?? inv.customerDic ?? null;

  const jobIdFinal = String(inv.jobId ?? "").trim();
  let contractBankFinal: {
    bankAccountId: string | null;
    bankAccountNumber: string | null;
  } | null = null;
  let jobBankFinal: {
    bankAccountId: string | null;
    bankAccountNumber: string | null;
  } | null = null;
  if (jobIdFinal) {
    jobBankFinal = await loadJobBankSnapshot(
      params.firestore,
      params.companyId,
      jobIdFinal
    );
    const scf = String(inv.sourceContractId ?? "").trim();
    if (scf) {
      contractBankFinal = await loadWorkContractBankSnapshot(
        params.firestore,
        params.companyId,
        jobIdFinal,
        scf
      );
    }
  }
  const bankSnap = resolvePaymentAccount({
    bankAccounts: params.orgBankAccounts ?? [],
    overrideBankAccountId:
      params.bankAccountId !== undefined ? params.bankAccountId : inv.bankAccountId,
    contract: contractBankFinal,
    job: jobBankFinal,
    legacyCompanyBankLine: params.legacyCompanyBankAccount ?? null,
  });
  const bankText = formatBankBlockPlainLines(bankSnap, {
    variableSymbol: vs,
    amountGross,
    dueDate,
    currency: "CZK",
  });

  const supplierParty = formatSupplierPartyLines({
    companyName: params.supplierName,
    addressLines: params.supplierAddressLines || "",
    ico: supIco,
    dic: supDic,
  });
  const recipient = resolveInvoiceRecipient({
    fallbackCustomerName: params.customerName,
    customerAddressLines: params.customerAddressLines,
    customerPhone: params.customerPhone,
    customerEmail: params.customerEmail,
    customerIco: custIco,
    customerDic: custDic,
    supplierNameToAvoid: params.supplierName,
  });
  const customerParty = formatCustomerPartyLines(
    recipient.customerName,
    recipient.customerAddressLines,
    recipient.customerPhone,
    recipient.customerEmail,
    recipient.customerIco,
    recipient.customerDic
  );

  const advanceRows: SettlementAdvanceRow[] = [
    {
      label: "Souhrn záloh (účetní) — upraveno v dokladu",
      amountGross: roundMoney2(params.totalAdvancePaid),
    },
  ];
  const qr = buildInvoicePaymentQr({
    iban: bankSnap.iban,
    bankAccountNumber: bankSnap.bankAccountNumber,
    bankCode: bankSnap.bankCode,
    amountGross,
    variableSymbol: vs,
    message: paymentMessageForInvoice(invoiceNumber, params.jobName),
  });

  const html = buildFinalSettlementInvoiceHtml({
    logoUrl: params.logoUrl ?? null,
    supplierName: params.supplierName,
    supplierAddressText: supplierParty,
    customerName: recipient.customerName,
    customerAddressText: customerParty,
    invoiceNumber,
    issueDate,
    taxSupplyDate,
    dueDate,
    jobName: params.jobName,
    contractNumber:
      params.contractNumber != null && String(params.contractNumber).trim()
        ? String(params.contractNumber).trim()
        : null,
    variableSymbol: vs,
    bankAccountText: bankText,
    paymentDueDate: dueDate,
    paymentQrUrl: qr?.warning ? null : qr?.qrUrl ?? null,
    paymentQrWarning: qr?.warning ?? null,
    totalContractGross: roundMoney2(params.totalContractGross),
    advanceRows,
    totalAdvancePaid: roundMoney2(params.totalAdvancePaid),
    items: rows,
    amountNet,
    vatAmount,
    amountGross,
    primaryVatRateLabel: allSameVat ? `${rows[0].vatRate}` : "smíšené",
    note: params.notes?.trim() || "Vyúčtovací faktura — dokončení zakázky.",
  });

  /** Doplatek = součet položek (shodné s PDF „Celkem k úhradě“). */
  const amountToPay = roundMoney2(amountGross);

  await updateDoc(invRef, {
    amountNet,
    vatAmount,
    amountGross,
    vatRate: vatRateDoc,
    totalAmount: amountGross,
    totalContractAmount: roundMoney2(params.totalContractGross),
    totalAdvancePaid: roundMoney2(params.totalAdvancePaid),
    amountToPay,
    ...withIssuedInvoicePdfHtml(html),
    items: itemsRowsForFirestore(rows),
    notes: params.notes ?? "",
    variableSymbol: vs,
    issueDate,
    dueDate,
    taxSupplyDate,
    customerName: recipient.customerName,
    customerAddressLines: recipient.customerAddressLines,
    customerPhone: recipient.customerPhone,
    customerEmail: recipient.customerEmail,
    supplierIco: supIco,
    supplierDic: supDic,
    customerIco: recipient.customerIco,
    customerDic: recipient.customerDic,
    bankAccountId: bankSnap.bankAccountId,
    bankAccountNumber: bankSnap.bankAccountNumber,
    bankCode: bankSnap.bankCode,
    iban: bankSnap.iban,
    swift: bankSnap.swift,
    updatedAt: serverTimestamp(),
    updatedBy: params.userId,
  });

  return { pdfHtml: html };
}

/** Úprava textů a dat daňového dokladu — částky zůstávají (vazba na finance). */
export async function updateTaxReceiptDocument(params: {
  firestore: Firestore;
  companyId: string;
  invoiceId: string;
  jobName: string;
  customerName: string;
  customerAddressLines: string;
  customerSnapshot?: InvoiceCustomerSnapshot | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  supplierName: string;
  supplierAddressLines: string;
  userId: string;
  logoUrl?: string | null;
  issueDate?: string;
  taxSupplyDate?: string;
  paymentDate?: string;
  variableSymbol?: string;
  supplierIco?: string | null;
  supplierDic?: string | null;
  customerIco?: string | null;
  customerDic?: string | null;
  orgBankAccounts?: OrgBankAccountRow[];
  bankAccountId?: string | null;
  legacyCompanyBankAccount?: string | null;
  note?: string;
}): Promise<{ pdfHtml: string }> {
  const invRef = doc(
    params.firestore,
    "companies",
    params.companyId,
    "invoices",
    params.invoiceId
  );
  const snap = await getDoc(invRef);
  if (!snap.exists()) throw new Error("Doklad neexistuje.");
  const invBefore = snap.data() as {
    type?: string;
    documentNumber?: string;
    relatedInvoiceId?: string;
    jobId?: string;
    paymentDate?: string;
    issueDate?: string;
    taxSupplyDate?: string;
    variableSymbol?: string;
    amountNet?: number;
    vatRate?: number;
    vatAmount?: number;
    amountGross?: number;
    bankAccountId?: string | null;
    supplierIco?: string | null;
    supplierDic?: string | null;
    customerIco?: string | null;
    customerDic?: string | null;
    customerId?: string | null;
    customerName?: string;
    customerAddressLines?: string;
    customerPhone?: string | null;
    customerEmail?: string | null;
    customerSnapshot?: InvoiceCustomerSnapshot | null;
    note?: string;
  };
  const inv = invBefore;
  if (inv.type !== JOB_INVOICE_TYPES.TAX_RECEIPT) {
    throw new Error("Upravit lze jen daňový doklad k platbě.");
  }
  const relatedId = String(inv.relatedInvoiceId ?? "");
  let relatedInvoiceNumber = "—";
  let parentAdvBankId: string | null = null;
  let advanceSourceContractId: string | null = null;
  if (relatedId) {
    const advRef = doc(
      params.firestore,
      "companies",
      params.companyId,
      "invoices",
      relatedId
    );
    const advSnap = await getDoc(advRef);
    if (advSnap.exists()) {
      const a = advSnap.data() as {
        invoiceNumber?: string;
        bankAccountId?: string | null;
        sourceContractId?: string | null;
      };
      relatedInvoiceNumber = String(a.invoiceNumber ?? "") || "—";
      parentAdvBankId =
        a.bankAccountId != null ? String(a.bankAccountId).trim() : null;
      advanceSourceContractId =
        a.sourceContractId != null ? String(a.sourceContractId).trim() : null;
    }
  }

  const documentNumber = String(inv.documentNumber ?? "");
  const paymentDate = String(
    params.paymentDate ?? inv.paymentDate ?? new Date().toISOString().slice(0, 10)
  );
  const issueDate = String(
    params.issueDate ?? inv.issueDate ?? paymentDate
  );
  const taxSupplyDate = String(
    params.taxSupplyDate ?? inv.taxSupplyDate ?? paymentDate
  );
  const vs =
    params.variableSymbol != null && String(params.variableSymbol).trim()
      ? String(params.variableSymbol).trim()
      : inv.variableSymbol && String(inv.variableSymbol).trim()
        ? String(inv.variableSymbol).trim()
        : variableSymbolFromInvoiceNumber(documentNumber);

  const supIco = params.supplierIco ?? inv.supplierIco ?? null;
  const supDic = params.supplierDic ?? inv.supplierDic ?? null;
  const custIco = params.customerIco ?? inv.customerIco ?? null;
  const custDic = params.customerDic ?? inv.customerDic ?? null;

  const jobIdTax = String(inv.jobId ?? "").trim();
  let contractBankTax: {
    bankAccountId: string | null;
    bankAccountNumber: string | null;
  } | null = null;
  let jobBankTax: {
    bankAccountId: string | null;
    bankAccountNumber: string | null;
  } | null = null;
  if (jobIdTax) {
    jobBankTax = await loadJobBankSnapshot(
      params.firestore,
      params.companyId,
      jobIdTax
    );
    if (advanceSourceContractId) {
      contractBankTax = await loadWorkContractBankSnapshot(
        params.firestore,
        params.companyId,
        jobIdTax,
        advanceSourceContractId
      );
    }
  }
  const bankSnap = resolvePaymentAccount({
    bankAccounts: params.orgBankAccounts ?? [],
    overrideBankAccountId:
      params.bankAccountId !== undefined ? params.bankAccountId : inv.bankAccountId,
    contract: contractBankTax,
    job: jobBankTax,
    parentDocumentBankAccountId: parentAdvBankId,
    legacyCompanyBankLine: params.legacyCompanyBankAccount ?? null,
  });
  const snapRecipient: InvoiceCustomerSnapshot =
    params.customerSnapshot ??
    snapshotFromInvoiceRecord({
      ...(invBefore as Record<string, unknown>),
      customerName: params.customerName,
      customerAddressLines: params.customerAddressLines,
      customerIco: custIco,
      customerDic: custDic,
      customerPhone: params.customerPhone ?? invBefore.customerPhone,
      customerEmail: params.customerEmail ?? invBefore.customerEmail,
    });

  const resolvedName =
    invoiceRecipientDisplayName(snapRecipient) || params.customerName.trim() || "Odběratel";
  const resolvedAddr =
    String(params.customerAddressLines ?? "").trim() ||
    invoiceRecipientAddressLines(snapRecipient);
  const resolvedPhone =
    params.customerPhone ??
    snapRecipient.phone ??
    invBefore.customerPhone ??
    null;
  const resolvedEmail =
    params.customerEmail ??
    snapRecipient.email ??
    invBefore.customerEmail ??
    null;
  const resolvedIco = custIco ?? snapRecipient.ico ?? null;
  const resolvedDic = custDic ?? snapRecipient.dic ?? null;

  const recipient = resolveInvoiceRecipient({
    fallbackCustomerName: resolvedName,
    customerAddressLines: resolvedAddr,
    customerPhone: resolvedPhone,
    customerEmail: resolvedEmail,
    customerIco: resolvedIco,
    customerDic: resolvedDic,
    supplierNameToAvoid: params.supplierName,
  });
  const customerParty = formatCustomerPartyLines(
    recipient.customerName,
    recipient.customerAddressLines,
    recipient.customerPhone,
    recipient.customerEmail,
    recipient.customerIco,
    recipient.customerDic
  );
  const supplierParty = formatSupplierPartyLines({
    companyName: params.supplierName,
    addressLines: params.supplierAddressLines || "",
    ico: supIco,
    dic: supDic,
  });

  const amountNet = Number(inv.amountNet) || 0;
  const vatRate = normalizeVatRate(Number(inv.vatRate) || 21);
  const vatAmount = Number(inv.vatAmount) || 0;
  const amountGross = Number(inv.amountGross) || 0;

  const bankText = formatBankBlockPlainLines(bankSnap, {
    variableSymbol: vs,
    amountGross,
    dueDate: paymentDate,
    currency: "CZK",
  });

  const qr = buildInvoicePaymentQr({
    iban: bankSnap.iban,
    bankAccountNumber: bankSnap.bankAccountNumber,
    bankCode: bankSnap.bankCode,
    amountGross,
    variableSymbol: vs,
    message: paymentMessageForInvoice(documentNumber, params.jobName),
  });
  const html = buildTaxReceiptHtml({
    logoUrl: params.logoUrl ?? null,
    supplierName: params.supplierName,
    supplierAddressText: supplierParty,
    customerName: recipient.customerName,
    customerAddressText: customerParty,
    documentNumber,
    issueDate,
    taxSupplyDate,
    paymentDate,
    relatedInvoiceNumber,
    jobName: params.jobName,
    amountNet,
    vatRate,
    vatAmount,
    amountGross,
    variableSymbol: vs,
    bankAccountText: bankText,
    paymentQrUrl: qr?.warning ? null : qr?.qrUrl ?? null,
    paymentQrWarning: qr?.warning ?? null,
    note: params.note ?? inv.note,
  });

  const nextSnapshot: InvoiceCustomerSnapshot = {
    ...snapRecipient,
    customerId:
      snapRecipient.customerId ??
      (params.customerSnapshot?.customerId ?? invBefore.customerId ?? null),
    companyName: snapRecipient.companyName ?? null,
    firstName: snapRecipient.firstName ?? null,
    lastName: snapRecipient.lastName ?? null,
    street: snapRecipient.street ?? null,
    city: snapRecipient.city ?? null,
    postalCode: snapRecipient.postalCode ?? null,
    country: snapRecipient.country ?? "CZ",
    ico: resolvedIco,
    dic: resolvedDic,
    email: resolvedEmail ?? null,
    phone: resolvedPhone ?? null,
  };

  await updateDoc(invRef, {
    customerName: recipient.customerName,
    customerAddressLines: recipient.customerAddressLines,
    customerPhone: recipient.customerPhone,
    customerEmail: recipient.customerEmail,
    customerId: nextSnapshot?.customerId ?? invBefore.customerId ?? null,
    customerSnapshot: nextSnapshot,
    issueDate,
    taxSupplyDate,
    paymentDate,
    variableSymbol: vs,
    ...withIssuedInvoicePdfHtml(html),
    note: params.note ?? inv.note ?? "",
    supplierIco: supIco,
    supplierDic: supDic,
    customerIco: custIco,
    customerDic: custDic,
    bankAccountId: bankSnap.bankAccountId,
    bankAccountNumber: bankSnap.bankAccountNumber,
    bankCode: bankSnap.bankCode,
    iban: bankSnap.iban,
    swift: bankSnap.swift,
    updatedAt: serverTimestamp(),
    updatedBy: params.userId,
  });

  try {
    await addDoc(collection(params.firestore, "companies", params.companyId, "activityLogs"), {
      organizationId: params.companyId,
      companyId: params.companyId,
      userId: params.userId,
      actionType: "TAX_DOCUMENT_UPDATED",
      actionLabel: "Úprava daňového dokladu k platbě",
      entityType: "invoice",
      entityId: params.invoiceId,
      jobId: inv.jobId ?? null,
      metadata: {
        documentNumber,
        oldCustomerSnapshot: invBefore.customerSnapshot ?? null,
        newCustomerSnapshot: nextSnapshot,
      },
      createdAt: serverTimestamp(),
    });
  } catch {
    /* audit must not block save */
  }

  return { pdfHtml: html };
}

export async function deleteJobInvoice(params: {
  firestore: Firestore;
  companyId: string;
  jobId: string;
  invoiceId: string;
  userId: string;
}): Promise<void> {
  const invRef = doc(
    params.firestore,
    "companies",
    params.companyId,
    "invoices",
    params.invoiceId
  );
  const snap = await getDoc(invRef);
  if (!snap.exists()) throw new Error("Doklad neexistuje.");
  const data = snap.data() as {
    type?: string;
    paidGrossReceived?: number;
    jobId?: string;
    isDeleted?: unknown;
  };
  if (data.isDeleted === true) {
    throw new Error("Doklad je již smazaný.");
  }
  if (data.jobId !== params.jobId) {
    throw new Error("Doklad nepatří k této zakázce.");
  }
  if (data.type === JOB_INVOICE_TYPES.ADVANCE) {
    const paid = Number(data.paidGrossReceived) || 0;
    if (paid > 0.01) {
      throw new Error(
        "Zálohovou fakturu s připsanými platbami nelze skrýt. Nejdřív vyřešte související úhrady."
      );
    }
  }

  await updateDoc(invRef, {
    isDeleted: true,
    deletedAt: serverTimestamp(),
    deletedBy: params.userId,
    updatedAt: serverTimestamp(),
    updatedBy: params.userId,
  });

  await softDeleteLinkedDocumentsForInvoice(
    params.firestore,
    params.companyId,
    params.invoiceId,
    params.userId
  );
}
