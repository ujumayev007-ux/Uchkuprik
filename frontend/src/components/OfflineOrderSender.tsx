import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { t } from '../i18n';
import { formatOrderNo } from '../lib/uzbek-number';
import { flushOutbox, onOfflineOrderSent } from '../lib/order-outbox';
import { useServerDown } from '../lib/serverState';
import { printForKitchen } from './TerminalPrinter';
import { useToast } from './ui';

/**
 * Sends the orders kept on this device as soon as the server answers again, prints
 * their kitchen tickets on this terminal (when it prints) and tells the cashier.
 */
export function OfflineOrderSender() {
  const toast = useToast();
  const client = useQueryClient();
  const down = useServerDown();
  useEffect(
    () =>
      onOfflineOrderSent((entry) => {
        if (entry.orderId) printForKitchen(entry.orderId, toast);
        toast(
          `${t.connection.sentLater}${entry.number ? ` ${formatOrderNo(entry.number)}` : ''}`,
        );
        void client.invalidateQueries({ queryKey: ['orders'] });
      }),
    [toast, client],
  );
  // The connection came back (server reachable, network up): send at once.
  useEffect(() => {
    if (!down) void flushOutbox();
  }, [down]);
  useEffect(() => {
    const send = () => void flushOutbox();
    window.addEventListener('online', send);
    return () => window.removeEventListener('online', send);
  }, []);
  return null;
}
