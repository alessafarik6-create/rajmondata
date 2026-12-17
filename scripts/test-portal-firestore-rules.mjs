import assert from "node:assert/strict";
import { initializeApp, deleteApp } from "firebase/app";
import { connectFirestoreEmulator, getFirestore, collection, getDocs, query, where, doc, getDoc, setDoc, updateDoc, writeBatch, runTransaction, serverTimestamp, terminate } from "firebase/firestore";
import { initializeApp as initializeAdmin, deleteApp as deleteAdmin } from "firebase-admin/app";
import { getFirestore as adminFirestore } from "firebase-admin/firestore";

const projectId = "demo-portal-review";
assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? "", /^127\.0\.0\.1:/);
const admin = initializeAdmin({ projectId });
const db = adminFirestore(admin);
const apps = [];
const clients = [];
const [host, port] = process.env.FIRESTORE_EMULATOR_HOST.split(":");

function client(uid, provider = "password") {
  const app = initializeApp({ projectId }, uid ?? "public");
  const firestore = getFirestore(app);
  const options = uid ? { mockUserToken: { sub: uid, firebase: { sign_in_provider: provider } } } : {};
  connectFirestoreEmulator(firestore, host, Number(port), options);
  apps.push(app);
  clients.push(firestore);
  return firestore;
}

async function denied(operation) {
  await assert.rejects(operation, (error) => error.code === "permission-denied");
}

try {
  const fixtures = {
    "users/owner-a": { uid: "owner-a", id: "owner-a", role: "owner", companyId: "a", globalRoles: [] },
    "users/admin-a": { uid: "admin-a", role: "admin", companyId: "a", employeeId: "admin-a", globalRoles: [] },
    "users/worker-a": { uid: "worker-a", id: "worker-a", role: "employee", companyId: "a", employeeId: "worker-a", globalRoles: [] },
    "users/anon-a": { id: "anon-a", role: "owner", companyId: "a", globalRoles: [] },
    "companies/a": { id: "a", ownerId: "owner-a", ownerUserId: "owner-a", isActive: true },
    "companies/a/jobs/fixture": { name: "Fixture" },
    "companies/a/customers/sample": { name: "Fixture" },
    "companies/a/employees/admin-a": { role: "orgAdmin", isActive: true },
    "companies/a/employees/hidden": { isActive: false, isVisible: false },
    "companies/a/employees/removed": { membershipStatus: "removed" },
    "companies/a/userDashboardLayouts/worker-a_a": { userId: "worker-a", organizationId: "a" },
    "companies/a/employees/worker-a": { isActive: true },
    "companies/a/employees/worker-a/private/settings": { test: true },
    "companies/a/email_accounts/sample/private/settings": { test: true },
    "companies/b": { id: "b", ownerId: "owner-b", ownerUserId: "owner-b", isActive: true },
    "companies/b/employees/worker-b": { isActive: true },
    "společnosti/a": { id: "a", ownerId: "owner-a", ownerUserId: "owner-a", isActive: true },
    "společnosti/b": { id: "b", ownerId: "owner-b", ownerUserId: "owner-b", isActive: true },
    "superadmins/sample": { fixture: true },
    "helpContent/global": { companyId: "global", module: "jobs", isActive: true },
    "helpContent/own": { companyId: "a", module: "jobs", isActive: true },
    "helpContent/inactive": { companyId: "a", module: "jobs", isActive: false },
    "helpContent/foreign": { companyId: "b", module: "jobs", isActive: true },
  };
  await Promise.all(Object.entries(fixtures).map(([path, value]) => db.doc(path).set(value)));
  const owner = client("owner-a");
  const administrator = client("admin-a");
  const worker = client("worker-a");
  const publicClient = client();
  const anonymous = client("anon-a", "anonymous");
  await denied(getDoc(doc(publicClient, "companies/a")));
  await denied(getDoc(doc(anonymous, "companies/a")));
  await denied(getDoc(doc(owner, "companies/b")));
  assert.equal((await getDocs(collection(owner, "companies/a/jobs"))).size, 1);
  const dashboardCollections = [
    "employees", "customers", "finance", "documents", "customer_activities",
    "employee_activities", "attendance", "daily_work_reports", "chat",
    "work_segments", "import_lead_overlays", "lead_meetings",
  ];
  for (const name of dashboardCollections) {
    await getDocs(collection(owner, "companies", "a", name));
  }
  for (const name of dashboardCollections) {
    await getDocs(collection(administrator, "companies", "a", name));
  }
  assert.deepEqual((await getDocs(collection(administrator, "companies/a/employees"))).docs.map((d) => d.id),
    ["admin-a", "hidden", "removed", "worker-a"]);
  const adminLayout = doc(administrator, "companies/a/userDashboardLayouts/admin-a_a");
  assert.equal((await getDoc(adminLayout)).exists(), false);
  await setDoc(adminLayout, { userId: "admin-a", organizationId: "a", items: [] });
  assert.equal((await getDoc(adminLayout)).exists(), true);
  await denied(getDoc(doc(administrator, "companies/a/userDashboardLayouts/worker-a_a")));
  await denied(getDoc(doc(publicClient, "companies/a/userDashboardLayouts/admin-a_a")));
  await denied(getDocs(collection(anonymous, "companies/a/employees")));
  await denied(getDocs(collection(administrator, "users")));
  await denied(getDoc(doc(worker, "companies/a/userDashboardLayouts/admin-a_a")));
  await denied(getDocs(collection(administrator, "companies/b/employees")));
  await denied(getDocs(collection(worker, "companies/a/employees")));
  await denied(getDoc(doc(worker, "companies/a/employees/hidden")));
  await denied(getDoc(doc(worker, "companies/a/employees/removed")));
  assert.equal((await getDoc(doc(worker, "companies/a/employees/worker-a"))).exists(), true);
  await denied(getDocs(collection(owner, "companies/b/jobs")));
  await denied(getDocs(collection(worker, "companies/a/jobs")));
  await denied(getDoc(doc(owner, "společnosti/b")));
  await denied(getDoc(doc(owner, "superadmins/sample")));
  const help = (scope) => getDocs(query(collection(owner, "helpContent"),
    where("companyId", "==", scope), where("isActive", "==", true)));
  assert.deepEqual((await help("global")).docs.map((d) => d.id), ["global"]);
  assert.deepEqual((await help("a")).docs.map((d) => d.id), ["own"]);
  await denied(help("b"));
  await denied(getDocs(collection(owner, "users")));
  await denied(updateDoc(doc(worker, "users/worker-a"), { role: "admin" }));
  await denied(updateDoc(doc(worker, "users/worker-a"), { companyId: "b" }));
  await denied(updateDoc(doc(owner, "companies/a"), { isActive: false }));
  await denied(updateDoc(doc(owner, "společnosti/a"), { ownerId: "worker-a" }));
  assert.equal((await getDoc(doc(owner, "companies/a"))).data().id, "a");
  assert.equal((await getDoc(doc(owner, "společnosti/a"))).data().id, "a");
  await updateDoc(doc(owner, "companies/a"), { companyName: "Updated" });
  await updateDoc(doc(owner, "společnosti/a"), { companyName: "Updated" });
  await updateDoc(doc(worker, "users/worker-a"), { language: "cs" });
  assert.equal((await getDoc(doc(owner, "companies/a/customers/sample"))).data().name, "Fixture");
  await denied(getDoc(doc(owner, "companies/a/employees/worker-a/private/settings")));
  await denied(getDoc(doc(owner, "companies/a/email_accounts/sample/private/settings")));
  const fresh = client("new-owner");
  await denied(setDoc(doc(fresh, "users/new-owner"), {
    uid: "new-owner", companyId: "b", role: "owner", globalRoles: [],
  }));
  const registration = writeBatch(fresh);
  const company = { id: "registered", ownerId: "new-owner", ownerUserId: "new-owner", active: false, isActive: false };
  registration.set(doc(fresh, "companies/registered"), company);
  registration.set(doc(fresh, "společnosti/registered"), company);
  registration.set(doc(fresh, "company_licenses/registered"), { companyId: "registered", status: "pending", active: false });
  registration.set(doc(fresh, "users/new-owner"), {
    id: "new-owner", uid: "new-owner", role: "owner", companyId: "registered", globalRoles: [],
  });
  registration.set(doc(fresh, "users/new-owner/company_roles/registered"), { role: "owner" });
  await registration.commit();
  assert.equal((await getDoc(doc(fresh, "companies/registered"))).data().id, "registered");
  for (const [uid, level] of [["invoice-manager", "write"], ["invoice-reader", "read"]]) {
    const employee = { role: "manager", isActive: true, portalModulePermissions: { invoices: level } };
    await db.doc(`users/${uid}`).set({ role: "manager", companyId: "a", employeeId: uid });
    await db.doc(`companies/a/employees/${uid}`).set(employee);
  }
  const issueInvoice = (firestore, uid, companyId, invoiceId) => runTransaction(firestore, async (tx) => {
    const counter = doc(firestore, `companies/${companyId}/settings/documentCounters`);
    const value = Number((await tx.get(counter)).data()?.ZF_2026 ?? 0);
    tx.set(counter, { ZF_2026: value + 1, updatedAt: serverTimestamp() }, { merge: true });
    tx.set(doc(firestore, `companies/${companyId}/invoices/${invoiceId}`), {
      companyId, jobId: "fixture", type: "advance_invoice", createdBy: uid,
    });
    tx.set(doc(firestore, `companies/${companyId}/jobs/fixture/billingDocuments/${invoiceId}`), {
      companyId, jobId: "fixture", invoiceId, kind: "advance_invoice", createdBy: uid,
    });
  });
  const invoiceManager = client("invoice-manager");
  const invoiceReader = client("invoice-reader");
  await issueInvoice(invoiceManager, "invoice-manager", "a", "issued-fixture");
  await denied(issueInvoice(invoiceReader, "invoice-reader", "a", "denied-fixture"));
  await denied(setDoc(doc(invoiceReader, "companies/a/invoices/direct-denied"), { companyId: "a" }));
  await denied(issueInvoice(invoiceManager, "invoice-manager", "b", "foreign-fixture"));
  await denied(issueInvoice(publicClient, "public", "a", "public-fixture"));
  assert.equal((await db.doc("companies/a/settings/documentCounters").get()).data().ZF_2026, 1);
  assert.equal((await db.doc("companies/a/invoices/issued-fixture").get()).exists, true);
  assert.equal((await db.doc("companies/a/jobs/fixture/billingDocuments/issued-fixture").get()).exists, true);
  assert.equal((await db.doc("companies/a/invoices/denied-fixture").get()).exists, false);
  const docSyncPayload = {
    companyId: "a", jobId: "fixture", createdBy: "admin-a",
    amount: 125, amountNet: 125, amountGross: 125, vatRate: 0,
    vatAmount: 0, date: "2026-12-17", source: "company_document",
  };
  const receivedDoc = doc(administrator, "companies/a/documents/received-fixture");
  await setDoc(receivedDoc, { amountNet: 125, assignmentType: "job_cost", jobId: "fixture" });
  const expensePath = "companies/a/jobs/fixture/expenses/document-fixture";
  const expenseSave = writeBatch(administrator);
  expenseSave.set(doc(administrator, expensePath), {
    ...docSyncPayload, dokladId: receivedDoc.id, fileName: "fixture.pdf",
    fileUrl: "https://example.test/fixture.pdf", fileType: "pdf",
  });
  expenseSave.update(receivedDoc, {
    linkedExpenseId: "document-fixture", allocationJobIds: ["fixture"], updatedAt: serverTimestamp(),
  });
  await expenseSave.commit();
  assert.equal((await getDoc(receivedDoc)).data().linkedExpenseId, "document-fixture");
  assert.equal((await getDoc(doc(administrator, expensePath))).data().dokladId, receivedDoc.id);

  const issuedDoc = doc(administrator, "companies/a/documents/issued-document-fixture");
  await setDoc(issuedDoc, { amountNet: 125, assignmentType: "job_cost", jobId: "fixture" });
  await runTransaction(administrator, async (tx) => {
    const job = doc(administrator, "companies/a/jobs/fixture");
    const income = doc(administrator, "companies/a/jobs/fixture/incomes", issuedDoc.id);
    await tx.get(income);
    await tx.get(job);
    tx.set(income, { ...docSyncPayload, type: "income", companyDocumentId: issuedDoc.id });
    tx.update(job, { paidAmountNet: 125, paidAmountGross: 125 });
    tx.update(issuedDoc, { linkedIncomeId: issuedDoc.id, updatedAt: serverTimestamp() });
  });
  assert.equal((await getDoc(issuedDoc)).data().linkedIncomeId, issuedDoc.id);

  for (const [firestore, path, uid, companyId] of [
    [worker, "companies/a/jobs/fixture/expenses/worker", "worker-a", "a"],
    [publicClient, "companies/a/jobs/fixture/expenses/public", "public", "a"],
    [administrator, "companies/b/jobs/fixture/expenses/foreign", "admin-a", "b"],
  ]) {
    await denied(setDoc(doc(firestore, path), { ...docSyncPayload, companyId, createdBy: uid }));
  }

  const payrollCollections = [
    "daily_work_reports", "employee_day_payouts", "advances", "payroll_period_payments",
    "employee_debts", "employee_debt_payments", "employee_debt_history",
  ];
  for (const [uid, level] of [["payroll-view", "read"], ["payroll-write", "write"], ["payroll-none", "none"]]) {
    await db.doc(`users/${uid}`).set({ role: "manager", companyId: "a", employeeId: uid });
    await db.doc(`companies/a/employees/${uid}`).set({
      role: "manager", isActive: true, portalModulePermissionsMaterialized: true, portalModulePermissions: { labor: level },
    });
  }
  const viewer = client("payroll-view");
  const writer = client("payroll-write");
  const noPayroll = client("payroll-none");
  for (const name of payrollCollections) {
    await db.doc(`companies/a/${name}/payroll-fixture`).set({ companyId: "a", employeeId: "worker-a" });
    assert.equal((await getDocs(collection(viewer, "companies", "a", name))).size, 1);
    assert.equal((await getDocs(collection(writer, "companies", "a", name))).size, 1);
    await denied(getDocs(collection(noPayroll, "companies", "a", name)));
    await denied(getDocs(collection(viewer, "companies", "b", name)));
    await denied(getDocs(collection(worker, "companies", "a", name)));
    await denied(getDocs(collection(publicClient, "companies", "a", name)));
  }
  await denied(updateDoc(doc(writer, "companies/a/employee_day_payouts/payroll-fixture"), { paid: true }));
  console.log("Firestore tenant, registration, profile and private-data checks passed.");
} finally {
  await Promise.all(clients.map(terminate));
  await Promise.all(apps.map(deleteApp));
  await deleteAdmin(admin);
}
