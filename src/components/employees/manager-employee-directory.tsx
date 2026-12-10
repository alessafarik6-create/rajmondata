"use client";

import { useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useCompany } from "@/firebase";
import { usePortalEmployeeOptions } from "@/hooks/use-portal-employee-options";
import { employeePortalRoleLabel, parseEmployeePortalRole } from "@/lib/employee-portal-role";
import { EMPLOYEE_DIRECTORY_FILTER_LABELS } from "@/lib/employee-directory-visibility";

export function ManagerEmployeeDirectory() {
  const { companyId } = useCompany();
  const { data, isLoading, error } = usePortalEmployeeOptions(companyId, "employees");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("active_visible");

  const normalizedSearch = search.trim().toLocaleLowerCase("cs");
  const employees = (data ?? []).filter((row) => {
    if (filter === "active_visible" && (row.isActive !== true || row.isVisible !== true)) return false;
    return `${row.displayName ?? ""} ${row.position ?? ""}`
      .toLocaleLowerCase("cs").includes(normalizedSearch);
  }).sort((a, b) => String(a.displayName).localeCompare(String(b.displayName), "cs"));

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <h1 className="portal-page-title text-2xl md:text-3xl">Zaměstnanci</h1>
      <Card>
        <div className="flex flex-wrap gap-3 border-b p-4">
          <Input
            aria-label="Hledat zaměstnance"
            placeholder="Hledat podle jména nebo pozice"
            className="w-full sm:max-w-xs"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <Select value={filter} onValueChange={setFilter}>
            <SelectTrigger aria-label="Zobrazení zaměstnanců" className="w-full sm:w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="active_visible">{EMPLOYEE_DIRECTORY_FILTER_LABELS.active_visible}</SelectItem>
              <SelectItem value="all_available">{EMPLOYEE_DIRECTORY_FILTER_LABELS.all_available}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <CardContent className="p-0">
          {error ? (
            <p role="alert" className="p-8 text-center text-destructive">Seznam zaměstnanců se nepodařilo načíst.</p>
          ) : isLoading || !companyId ? (
            <p role="status" className="p-8 text-center text-muted-foreground">Načítám zaměstnance…</p>
          ) : employees.length === 0 ? (
            <p className="p-8 text-center text-muted-foreground">Žádní zaměstnanci neodpovídají výběru.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Zaměstnanec</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {employees.map((employee) => (
                  <TableRow key={employee.id}>
                    <TableCell>
                      <div className="font-medium">{String(employee.displayName)}</div>
                      {typeof employee.position === "string" && employee.position ? (
                        <div className="text-xs text-muted-foreground">{employee.position}</div>
                      ) : null}
                    </TableCell>
                    <TableCell>{employeePortalRoleLabel(parseEmployeePortalRole(employee.role))}</TableCell>
                    <TableCell>
                      <Badge variant={employee.isActive ? "default" : "secondary"}>
                        {employee.isActive ? "Aktivní" : "Neaktivní"}
                      </Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
