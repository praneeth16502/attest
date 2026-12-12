import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ApiError, api, whenSignedOut } from "./api";

type State = "checking" | "open" | "signed-in" | "signed-out";

/**
 * Shows the dashboard only to a signed-in admin. A server without sign-in
 * configured (the local demo) answers /auth/me with 404, and the dashboard opens.
 */
export function SignInGate({ children }: { children: (signOut?: () => void) => ReactNode }) {
  const [state, setState] = useState<State>("checking");
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    whenSignedOut(() => {
      setExpired(true);
      setState("signed-out");
    });
    api
      .me()
      .then(() => setState("signed-in"))
      .catch((e: unknown) => setState(e instanceof ApiError && e.status === 401 ? "signed-out" : "open"));
  }, []);

  if (state === "checking") return <main className="fatal">Loading…</main>;
  if (state === "open") return <>{children()}</>;
  if (state === "signed-in") {
    return <>{children(() => void api.signOut().finally(() => (setExpired(false), setState("signed-out"))))}</>;
  }
  return <SignIn expired={expired} onDone={() => (setExpired(false), setState("signed-in"))} />;
}

function SignIn({ expired, onDone }: { expired: boolean; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.signIn(password);
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message.charAt(0).toUpperCase() + err.message.slice(1) + "." : "Couldn't reach Attest. Try again.");
      setPassword("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="signin">
      <form onSubmit={submit} aria-labelledby="signin-title">
        <div className="brand">
          <svg viewBox="0 0 32 32" aria-hidden="true">
            <rect width="32" height="32" rx="7" />
            <path d="M9 16.5l4.5 4.5L23 11.5" />
          </svg>
          Attest
        </div>
        <h1 id="signin-title">Sign in to review access</h1>
        {expired && <p className="fine">Your session ended. Sign in again to pick up where you left off.</p>}
        <label>
          Admin password
          <input type="password" autoComplete="current-password" autoFocus required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && (
          <p className="signin-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" disabled={busy || !password}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </main>
  );
}
