import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { apiClient } from '../api/client';
import { instanceQuery, profileQuery } from '../api/queries';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { validateNext } from '../routing/next';
import { ActionError, PasswordField, submit, SubmitButton, useAction, value, VerificationField } from './controls';
import { Dialog } from '../components/ui/dialog';

type VerificationScope = 'account' | 'master-key-download';
type SensitiveAction = (action: () => Promise<void>, scope?: VerificationScope) => Promise<void>;
const stepUpContext = createContext<SensitiveAction | null>(null);

export function useStepUp() {
  const execute = useContext(stepUpContext);
  if (!execute) throw new Error('Step-up requires an active workspace.');
  return execute;
}

export function StepUpProvider({ user, children }: {
  user: components['schemas']['UserProfileResponse']; children: ReactNode;
}) {
  const [prompt, setPrompt] = useState<VerificationScope>();
  const pending = useRef<{ scope: VerificationScope; resolve: (verified: boolean) => void; promise: Promise<boolean> } | undefined>(undefined);
  const finish = useCallback((verified: boolean) => {
    pending.current?.resolve(verified);
    pending.current = undefined;
    setPrompt(undefined);
  }, []);
  useEffect(() => () => { pending.current?.resolve(false); }, []);

  const execute = useCallback<SensitiveAction>(async function execute(action, scope = 'account') {
    try {
      await action();
    } catch (error) {
      if (!(error instanceof APIError && error.status === 403 && error.code === 'step_up_required')) throw error;
      const current = pending.current;
      if (current && current.scope !== scope) {
        await current.promise;
        return execute(action, scope);
      }
      if (!pending.current) {
        let resolve!: (verified: boolean) => void;
        const promise = new Promise<boolean>((done) => { resolve = done; });
        pending.current = { scope, resolve, promise };
        setPrompt(scope);
      }
      if (await pending.current.promise) await action();
    }
  }, []);

  return (
    <stepUpContext.Provider value={execute}>
      {children}
      {prompt && <StepUpPrompt scope={prompt} totp={user.totp_enabled} finish={finish} />}
    </stepUpContext.Provider>
  );
}

export function followProvider(authorizationURL: string) {
  const url = new URL(authorizationURL);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('The identity provider returned an invalid URL.');
  window.location.assign(url.href);
}

function StepUpPrompt({ scope, totp, finish }: { scope: VerificationScope; totp: boolean; finish: (verified: boolean) => void }) {
  const { data: instance } = useQuery(instanceQuery);
  const queryClient = useQueryClient();
  const href = useLocation({ select: (location) => location.href });
  const [recovery, setRecovery] = useState(false);
  const action = useAction();
  const masterKeyDownload = scope === 'master-key-download';
  const builtIn = instance?.login_modes?.includes('built_in') ?? true;

  return (
    <Dialog
      variant="account"
      phoneForm="sheet"
      title="Verify your identity"
      testID="step-up-dialog"
      dirty={action.pending ? true : undefined}
      close={() => {
        if (action.pending) return false;
        finish(false);
      }}
    >
      <p>{masterKeyDownload ? 'Verify your identity to download the Master Key.' : 'Confirm your credentials to continue.'}</p>
      {builtIn && <form className="account-form" method="post" action="/api/v1/auth/step-up" aria-label="Verify with password"
        onSubmit={submit((form) => void action.run(async () => {
          const result = requireData(await apiClient.POST('/api/v1/auth/step-up', {
            body: {
              password: value(form, 'step_up_password'), totp_code: value(form, 'totp_code') || undefined,
              master_key_download: masterKeyDownload || undefined,
              recovery_code: value(form, 'recovery_code').trim() || undefined,
            },
          }));
          queryClient.setQueryData(profileQuery.queryKey, (user) => user && { ...user, step_up_expires_at: result.step_up_expires_at });
          finish(true);
        }))}>
        <PasswordField name="step_up_password" label="Current password" />
        {totp && <>
          <VerificationField key={String(recovery)} recovery={recovery} />
          <button type="button" className="text-button" disabled={action.pending}
            onClick={() => { setRecovery(!recovery); action.clearError(); }}>
            {recovery ? 'Use an authenticator code' : 'Use a recovery code'}
          </button>
        </>}
        <SubmitButton pending={action.pending}>Verify and continue</SubmitButton>
      </form>}
      {instance?.oidc.available && <button type="button" className="secondary-button" disabled={action.pending}
        onClick={() => void action.run(async () => {
          const result = requireData(await apiClient.POST(masterKeyDownload ? '/api/v1/auth/oidc/step-up/master-key-download' : '/api/v1/auth/oidc/step-up', {
            params: { query: { next: validateNext(href) } },
          }));
          followProvider(result.authorization_url);
        })}>Verify with {instance.oidc.display_name || 'your identity provider'}</button>}
      {instance?.oidc.available && <small>After returning from your identity provider, repeat the action.</small>}
      <ActionError error={action.error} />
      <button type="button" className="text-button" onClick={() => finish(false)} disabled={action.pending}>Cancel</button>
    </Dialog>
  );
}
