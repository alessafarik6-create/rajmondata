'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';
import { errorEmitter } from '@/firebase/error-emitter';
import { toast } from '@/hooks/use-toast';
import { isGlobalAdminAppPath } from '@/lib/global-admin-shell';

export function FirebaseErrorListener() {
  const pathname = usePathname() ?? '';

  useEffect(() => {
    if (isGlobalAdminAppPath(pathname)) return;

    let warned = false;
    const unsubscribe = () => errorEmitter.off('permission-error', handleError);

    function handleError() {
      if (warned) return;
      warned = true;
      toast({
        variant: 'destructive',
        title: 'Část dat se nepodařilo načíst nebo uložit',
        description: 'Zkontrolujte svá oprávnění nebo se obraťte na správce organizace.',
      });
    }

    errorEmitter.on('permission-error', handleError);
    return unsubscribe;
  }, [pathname]);

  return null;
}
