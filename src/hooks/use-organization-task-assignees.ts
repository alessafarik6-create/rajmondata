"use client";

import { useEffect, useState } from "react";
import type { User } from "firebase/auth";

type Assignee = {
  id: string;
  displayName: string;
  role: string;
  status: string;
};

const emptyAssignees: Assignee[] = [];

export function useOrganizationTaskAssignees(user: User | null, companyId: string, enabled: boolean) {
  const key = enabled && user && companyId ? JSON.stringify([user.uid, companyId]) : null;
  const [result, setResult] = useState<{ key: string; users: Assignee[] } | null>(null);

  useEffect(() => {
    if (!user || !key) return;
    const controller = new AbortController();

    void (async () => {
      const token = await user.getIdToken();
      const response = await fetch("/api/company/tasks/assignees", {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Načtení řešitelů úkolů selhalo (${response.status}).`);
      const data = await response.json() as { companyId: string; users: Assignee[] };
      if (!controller.signal.aborted && data.companyId === companyId) {
        setResult({ key, users: data.users });
      }
    })().catch((error) => {
      if (!controller.signal.aborted) console.warn("[task assignees]", error);
    });

    return () => controller.abort();
  }, [user, key, companyId]);

  return result?.key === key ? result.users : emptyAssignees;
}
