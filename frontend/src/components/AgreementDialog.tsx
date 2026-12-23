import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  AGREEMENT_CLAUSES,
  AGREEMENT_INTRO,
  AGREEMENT_TITLE,
  AGREEMENT_VERSION,
} from '../content/agreement';
import { api, post } from '../lib/api';
import { Button, Dialog, FormError } from './ui';

/** The customer agreement text (numbered clauses). */
export function AgreementText() {
  return (
    <div className="stack agreement-text">
      <p className="muted small">Versiya: {AGREEMENT_VERSION}</p>
      <p>{AGREEMENT_INTRO}</p>
      <ol className="stack">
        {AGREEMENT_CLAUSES.map((clause) => (
          <li key={clause.title}>
            <b>{clause.title}.</b> {clause.text}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function AgreementDialog({
  open,
  onClose,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  footer?: React.ReactNode;
}) {
  return (
    <Dialog
      open={open}
      title={AGREEMENT_TITLE}
      onClose={onClose}
      wide
      footer={footer}
    >
      <AgreementText />
    </Dialog>
  );
}

type AgreementState = {
  version: string;
  current: boolean;
  canAccept: boolean;
  accepted: {
    version: string | null;
    at: string;
    username: string | null;
  } | null;
};

/**
 * Restaurant owner: the agreement was updated (or never accepted on this server).
 * Acceptance is recorded with the restaurant, version, time and the accepting user.
 */
export function AgreementBanner() {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const query = useQuery({
    queryKey: ['agreement'],
    queryFn: () => api<AgreementState>('/agreement'),
    retry: false,
    staleTime: 10 * 60_000,
  });
  const state = query.data;
  if (!state || state.current || !state.canAccept) return null;
  return (
    <div className="billing-banner warning" role="status">
      <span>
        {state.accepted
          ? `Mijoz shartnomasi yangilandi (versiya ${state.version}). Iltimos, o‘qib chiqing va qabul qiling.`
          : `FastFood mijoz shartnomasi (versiya ${state.version}) hali qabul qilinmagan. Iltimos, o‘qib chiqing va qabul qiling.`}
      </span>
      <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
        O‘qish
      </Button>
      <AgreementDialog
        open={open}
        onClose={() => setOpen(false)}
        footer={
          <>
            <FormError error={error} />
            <Button onClick={() => setOpen(false)}>Keyinroq</Button>
            <Button
              variant="primary"
              busy={busy}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  await post('/agreement/accept', { version: state.version });
                  setOpen(false);
                  await client.invalidateQueries({ queryKey: ['agreement'] });
                } catch (caught) {
                  setError(caught);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Roziman, qabul qilaman
            </Button>
          </>
        }
      />
    </div>
  );
}
