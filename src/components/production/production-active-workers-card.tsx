"use client";

import { useCallback } from "react";
import { Loader2 } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatDurationCs } from "@/lib/production-qr/format-duration-cs";
import { VYROBA_CARD } from "@/lib/production-mobile-ui";
import type { User } from "firebase/auth";
import { useProductionActiveWorkers } from "@/components/production/production-active-workers-dashboard";

type Props = {
  user: User | null | undefined;
};

export function ProductionActiveWorkersCard({ user }: Props) {
  const getIdToken = useCallback(() => {
    if (!user) return Promise.reject(new Error("Nepřihlášen"));
    return user.getIdToken();
  }, [user]);

  const { workers, loading, status } = useProductionActiveWorkers(user?.uid, getIdToken, 30_000);

  if (loading) {
    return (
      <Card className={VYROBA_CARD}>
        <CardContent className="py-6 flex justify-center">
          <Loader2 className="h-5 w-5 animate-spin" />
        </CardContent>
      </Card>
    );
  }
  if (status !== "ready" || workers.length === 0) return null;

  return (
    <Card className={VYROBA_CARD}>
      <CardHeader className="pb-2 max-lg:border-slate-700">
        <CardTitle className="text-base text-slate-900 max-lg:text-slate-50">
          Právě ve výrobě
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {workers.map((w) => (
          <div
            key={w.entryId}
            className="text-sm border-b border-border/60 pb-2 last:border-0 max-lg:border-slate-700"
          >
            <p className="font-medium text-slate-900 max-lg:text-slate-50">{w.employeeName}</p>
            <p className="text-muted-foreground max-lg:text-slate-400">{w.taskName}</p>
            <p className="text-muted-foreground max-lg:text-slate-400">{w.jobName}</p>
            <p className="tabular-nums text-orange-700 max-lg:text-orange-300">
              běží {formatDurationCs(w.runningSeconds)}
            </p>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}