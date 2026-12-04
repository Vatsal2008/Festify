// lib/walletLive.js — keeps an open wallet or ticket screen current.
//
// The server says when something on the wallet changed (a scan at the
// gate, QR codes released, a transfer); the wallet refetches once. While
// the stream is down the caller falls back to polling.
import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { tokenStore } from '@/lib/api/client';
import { subscribe } from '@/lib/sse';
import { queryKeys } from '@/constants/queryKeys';

/** true while the live stream is connected. */
export function useWalletLive(userId) {
  const qc = useQueryClient();
  const [live, setLive] = useState(false);

  useEffect(() => {
    if (!userId) return undefined;
    let opened = 0;
    const refresh = () => qc.invalidateQueries({ queryKey: queryKeys.tickets.wallet(userId) });
    const close = subscribe('/users/me/tickets/live', {
      headers: () => ({ Authorization: `Bearer ${tokenStore.get()}` }),
      onStatus: (status) => {
        setLive(status === 'open');
        // A change while disconnected would otherwise go unseen.
        if (status === 'open' && opened++ > 0) refresh();
      },
      onEvent: (name) => { if (name === 'tickets') refresh(); },
    });
    return () => { close(); setLive(false); };
  }, [userId, qc]);

  return live;
}
