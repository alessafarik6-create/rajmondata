"use client";

import { useEffect, useState } from "react";
import type { User } from "firebase/auth";
import type { UserRow } from "@/lib/job-notification-recipient-presets";

const emptyContacts = { users: [] as UserRow[], customerPortalUid: null as string | null };

export function useJobNotificationContacts(
  user: User | null | undefined,
  companyId: string | null | undefined,
  includeContacts: boolean,
  customerId?: string | null,
) {
  const key = user && companyId && (includeContacts || customerId)
    ? JSON.stringify([user.uid, companyId, includeContacts, customerId])
    : null;
  const [result, setResult] = useState<{ key: string; data: typeof emptyContacts } | null>(null);

  useEffect(() => {
    if (!key || !user || !companyId) return;
    const controller = new AbortController();
    const params = new URLSearchParams();
    if (includeContacts) params.set("contacts", "1");
    if (customerId) params.set("customerId", customerId);

    void (async () => {
      const token = await user.getIdToken();
      const response = await fetch(`/api/company/jobs/notification-contacts?${params}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Načtení kontaktů selhalo (${response.status}).`);
      const data = await response.json() as typeof emptyContacts & { companyId: string };
      if (!controller.signal.aborted && data.companyId === companyId) setResult({ key, data });
    })().catch((error) => {
      if (!controller.signal.aborted) console.warn("[job notification contacts]", error);
    });

    return () => controller.abort();
  }, [key, user, companyId, includeContacts, customerId]);

  return result?.key === key ? result.data : emptyContacts;
}
