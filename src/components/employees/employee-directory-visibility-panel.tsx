"use client";

import React, { useCallback, useEffect, useState } from "react";
import { useUser } from "@/firebase";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Loader2 } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import {
  parseEmployeeIsVisibleInDirectory,
  parseVisibleToUserIds,
} from "@/lib/employee-directory-visibility";

type OrgUser = {
  id: string;
  email?: string;
  displayName?: string;
  role?: string;
};

type ViewerOptions = {
  userId: string;
  companyId: string;
  users?: OrgUser[];
  error?: string;
};

const directoryVisibilityUrl = "/api/company/employees/directory-visibility";

function userLabel(u: OrgUser): string {
  const name = String(u.displayName ?? "").trim();
  const email = String(u.email ?? "").trim();
  if (name && email) return `${name} (${email})`;
  return name || email || u.id;
}

export function EmployeeDirectoryVisibilityPanel(props: {
  companyId: string;
  employeeId: string;
  employee: Record<string, unknown>;
  canManage: boolean;
  onSaved?: () => void;
}) {
  const { user } = useUser();
  const { companyId, canManage } = props;
  const [viewerOptions, setViewerOptions] = useState<ViewerOptions | null>(null);
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  const [isVisible, setIsVisible] = useState(
    parseEmployeeIsVisibleInDirectory(props.employee as { isVisible?: boolean; isActive?: boolean })
  );
  const [viewerIds, setViewerIds] = useState<string[]>(
    parseVisibleToUserIds(props.employee.visibleToUserIds)
  );

  useEffect(() => {
    setIsVisible(
      parseEmployeeIsVisibleInDirectory(props.employee as { isVisible?: boolean; isActive?: boolean })
    );
    setViewerIds(parseVisibleToUserIds(props.employee.visibleToUserIds));
  }, [props.employee]);

  useEffect(() => {
    setViewerOptions(null);
    if (!user || !companyId || !canManage) return;

    const controller = new AbortController();
    const scope = { userId: user.uid, companyId };
    const signedInUser = user;

    async function loadViewerOptions() {
      try {
        const token = await signedInUser.getIdToken();
        const response = await fetch(directoryVisibilityUrl, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        const result = (await response.json()) as {
          ok?: boolean;
          companyId?: string;
          users?: OrgUser[];
        };
        if (!response.ok || !result.ok || result.companyId !== companyId ||
            !Array.isArray(result.users)) {
          throw new Error("Unable to load company viewer options");
        }
        if (!controller.signal.aborted) {
          setViewerOptions({ ...scope, users: result.users });
        }
      } catch {
        if (!controller.signal.aborted) {
          setViewerOptions({ ...scope, error: "Uživatele firmy se nepodařilo načíst." });
        }
      }
    }

    void loadViewerOptions();
    return () => controller.abort();
  }, [user, companyId, canManage]);

  const currentOptions =
    viewerOptions && viewerOptions.userId === user?.uid && viewerOptions.companyId === companyId
      ? viewerOptions
      : null;

  const toggleViewer = (uid: string, checked: boolean) => {
    setViewerIds((prev) => {
      if (checked) return prev.includes(uid) ? prev : [...prev, uid];
      return prev.filter((id) => id !== uid);
    });
  };

  const save = useCallback(async () => {
    if (!user || !props.canManage) return;
    setSaving(true);
    try {
      const token = await user.getIdToken();
      const res = await fetch(directoryVisibilityUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          employeeIds: [props.employeeId],
          isVisible,
          action: isVisible ? "set_visible" : "set_hidden",
          visibleToUserIds: currentOptions?.users ? viewerIds : undefined,
        }),
      });
      const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !j.ok) throw new Error(j.error || "Uložení selhalo.");
      toast({ title: "Viditelnost uložena" });
      props.onSaved?.();
    } catch (e) {
      toast({
        variant: "destructive",
        title: "Viditelnost",
        description: e instanceof Error ? e.message : "Chyba uložení.",
      });
    } finally {
      setSaving(false);
    }
  }, [user, props, isVisible, viewerIds, currentOptions, toast]);

  if (!props.canManage) {
    const vis = parseEmployeeIsVisibleInDirectory(
      props.employee as { isVisible?: boolean; isActive?: boolean }
    );
    return (
      <p className="text-sm text-muted-foreground">
        {vis ? "Zaměstnanec je ve výchozím seznamu viditelný." : "Zaměstnanec je v seznamu skrytý."}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
        <div>
          <Label htmlFor="emp-visible-switch" className="text-sm font-medium">
            Zobrazovat v seznamu zaměstnanců
          </Label>
          <p className="text-xs text-muted-foreground">
            Skrytí neovlivní docházku, výplaty ani přístup do systému.
          </p>
        </div>
        <Switch id="emp-visible-switch" checked={isVisible} onCheckedChange={setIsVisible} />
      </div>

      <div>
        <h3 className="text-sm font-semibold">Kdo může tohoto zaměstnance vidět?</h3>
        <p className="mt-1 text-xs text-muted-foreground">
          Vyberte uživatele, kteří uvidí skrytého nebo neaktivního zaměstnance. Majitel a administrátor
          vidí všechny.
        </p>
        {!currentOptions || currentOptions.error ? (
          <p role="status" className="mt-3 text-sm text-muted-foreground">
            {currentOptions?.error ?? "Načítám uživatele firmy…"}
          </p>
        ) : currentOptions.users?.length ? (
          <ul className="mt-3 max-h-56 space-y-2 overflow-y-auto rounded-md border p-2">
            {currentOptions.users.map((u) => (
              <li key={u.id} className="flex items-center gap-2 text-sm">
                <Checkbox
                  id={`viewer-${u.id}`}
                  checked={viewerIds.includes(u.id)}
                  onCheckedChange={(c) => toggleViewer(u.id, c === true)}
                />
                <label htmlFor={`viewer-${u.id}`} className="cursor-pointer flex-1">
                  {userLabel(u)}
                  {u.role ? (
                    <span className="ml-2 text-xs text-muted-foreground">({u.role})</span>
                  ) : null}
                </label>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-3 text-sm text-muted-foreground">Ve firmě nejsou žádní uživatelé.</p>
        )}
      </div>

      <Button type="button" disabled={saving} onClick={() => void save()}>
        {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
        Uložit viditelnost
      </Button>
    </div>
  );
}
