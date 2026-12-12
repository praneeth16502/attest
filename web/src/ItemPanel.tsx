import { useEffect, useMemo, useState } from "react";
import { api, ApiError, type Decision, type Finding, type Person, type ReviewItem } from "./api";
import { FINDING, FINDING_HINT, GUARDRAIL, KIND, REC, ROUTING, WARNING, keyLabel, valueLabel } from "./labels";

interface Props {
  itemId: string;
  canDecide: boolean;
  onDecided: (id: string, d: Decision, taskCreated: boolean, exempted: boolean) => void;
  onReassigned: (id: string, name: string) => void;
}

const isoDate = (d: Date) => d.toISOString().slice(0, 10);

export function ItemPanel({ itemId, canDecide, onDecided, onReassigned }: Props) {
  const [data, setData] = useState<{ item: ReviewItem; findings: Finding[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [exempting, setExempting] = useState(false);
  const [reason, setReason] = useState("");
  const [expires, setExpires] = useState(isoDate(new Date(Date.now() + 90 * 864e5)));
  const [reassigning, setReassigning] = useState(false);

  useEffect(() => {
    api
      .item(itemId)
      .then(setData)
      .catch((e: Error) => setError(e.message));
  }, [itemId]);

  const hasSod = data?.findings.some((f) => f.type === "sod_conflict" && f.status === "open") ?? false;

  const decide = async (decision: Decision, exemption?: { reason: string; expiresAt: string }) => {
    if (!data || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.decide(itemId, { decision, ...(exemption ? { exemption } : {}) });
      onDecided(itemId, decision, Boolean(res.remediationTask), Boolean(exemption));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
      setBusy(false);
    }
  };

  // K / R / D decide, unless typing.
  useEffect(() => {
    if (!canDecide) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).closest("input, textarea, select")) return;
      const k = e.key.toLowerCase();
      if (k === "k") {
        e.preventDefault();
        if (hasSod) setExempting(true);
        else void decide("keep");
      } else if (k === "r") {
        e.preventDefault();
        void decide("revoke");
      } else if (k === "d") {
        e.preventDefault();
        void decide("downscope");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (error && !data) return <p className="empty">This item couldn't be loaded: {error}</p>;
  if (!data) return <p className="empty">Loading the evidence…</p>;

  const { item } = data;
  /** Highlights the cited row and brings it into view if it's off screen. */
  const light = (k: string) => {
    setHoverKey(k);
    const row = document.getElementById(`ev-${k}`);
    const pane = row?.closest(".detail");
    const bar = pane?.querySelector(".decide");
    if (!row || !pane) return;
    const r = row.getBoundingClientRect();
    const bottom = (bar ?? pane).getBoundingClientRect()[bar ? "top" : "bottom"];
    if (r.top >= pane.getBoundingClientRect().top && r.bottom <= bottom) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    row.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
  };
  const rank = { critical: 0, high: 1, medium: 2, low: 3 } as const;
  const findings = [...data.findings].sort((x, y) => rank[x.severity] - rank[y.severity]);
  const rec = item.recommendation;
  const cited = new Set(rec.citedEvidenceKeys);
  const d = item.display;

  return (
    <article className="item">
      <header className="item-head">
        <p className="kind">{KIND[d.identityKind ?? ""] ?? "Unlinked account"}</p>
        <h2>{d.identityName}</h2>
        <p className="grant">
          has <strong>{d.entitlementName}</strong> in <strong>{d.appName}</strong>
        </p>
        <dl className="facts">
          <div>
            <dt>Account</dt>
            <dd>{d.account}</dd>
          </div>
          <div>
            <dt>Role risk</dt>
            <dd>
              <span className={`sev ${d.entitlementRisk}`}>{d.entitlementRisk}</span>
              {d.sensitive && <span className="flag">sensitive</span>}
            </dd>
          </div>
          <div>
            <dt>Why you</dt>
            <dd>{ROUTING[item.routing.reason] ?? item.routing.reason}</dd>
          </div>
        </dl>
        {item.routing.warnings.length > 0 && (
          <p className="warn">Assigned despite a warning: {item.routing.warnings.map((w) => WARNING[w] ?? w).join(" ")}</p>
        )}
      </header>

      <section className={`recommendation ${rec.value}`} aria-label="Recommendation">
        <div className="rec-line">
          <span className="rec-word">{REC[rec.value]}</span>
          <span className="rec-meta">
            {rec.source === "llm" ? `Suggested by ${rec.model ?? "the model"}` : "Suggested by the rules"}, {Math.round(rec.confidence * 100)}% confident
          </span>
        </div>
        <ul className="reasons">
          {rec.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
        {rec.citedEvidenceKeys.length > 0 && (
          <p className="cites">
            Based on{" "}
            {rec.citedEvidenceKeys.map((k) => (
              <button
                key={k}
                className={`cite${hoverKey === k ? " on" : ""}`}
                onMouseEnter={() => light(k)}
                onFocus={() => light(k)}
                onClick={() => document.getElementById(`ev-${k}`)?.scrollIntoView({ block: "center", behavior: "smooth" })}
              >
                {keyLabel(k.split(".").slice(1).join(".") || k)}
              </button>
            ))}
          </p>
        )}
        {rec.guardrail && <p className="guardrail">{GUARDRAIL[rec.guardrail] ?? rec.guardrail}</p>}
      </section>

      <section className="evidence" aria-label="Evidence">
        {findings.length === 0 ? (
          <p className="none">No risk findings for this access. It's here because every grant gets reviewed.</p>
        ) : (
          findings.map((f) => <FindingBlock key={f._id} f={f} cited={cited} hoverKey={hoverKey} />)
        )}
      </section>

      <footer className="decide">
        {error && <p className="err">{error}</p>}
        {!canDecide ? (
          <p className="fine">Unassigned items can't be decided. Reassign this one to a reviewer.</p>
        ) : exempting ? (
          <form
            className="exempt"
            onSubmit={(e) => {
              e.preventDefault();
              void decide("keep", { reason, expiresAt: new Date(`${expires}T00:00:00`).toISOString() });
            }}
          >
            <p>
              <strong>Keep despite the segregation-of-duties conflict?</strong> Give a reason and an end date. The conflict comes back for
              review when the exemption ends.
            </p>
            <label>
              Reason
              <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} minLength={10} required autoFocus placeholder="e.g. covering payments while the AP lead is on leave" />
            </label>
            <label>
              Exemption ends
              <input type="date" value={expires} min={isoDate(new Date(Date.now() + 864e5))} max={isoDate(new Date(Date.now() + 365 * 864e5))} onChange={(e) => setExpires(e.target.value)} required />
            </label>
            <div className="buttons">
              <button type="submit" className="primary" disabled={busy || reason.trim().length < 10}>
                Keep with exemption
              </button>
              <button type="button" onClick={() => void decide("keep")} disabled={busy}>
                Keep without exemption
              </button>
              <button type="button" className="quiet" onClick={() => setExempting(false)}>
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <div className="buttons">
            {(["keep", "revoke", "downscope"] as const).map((dec) => (
              <button
                key={dec}
                className={`${dec}${rec.value === dec ? " primary" : ""}`}
                disabled={busy}
                onClick={() => (dec === "keep" && hasSod ? setExempting(true) : void decide(dec))}
              >
                {REC[dec]}
                <kbd>{dec[0]!.toUpperCase()}</kbd>
              </button>
            ))}
            <button className="quiet" onClick={() => setReassigning((v) => !v)} aria-expanded={reassigning}>
              Reassign
            </button>
          </div>
        )}
        {reassigning && <Reassign itemId={itemId} onDone={(name) => onReassigned(itemId, name)} />}
      </footer>
    </article>
  );
}

function FindingBlock({ f, cited, hoverKey }: { f: Finding; cited: Set<string>; hoverKey: string | null }) {
  const rows = useMemo(
    () => Object.entries(f.evidence).filter(([k, v]) => v !== undefined && !["app", "lastLoginAt", "lastUsedAt", "account", "identityName"].includes(k)),
    [f.evidence],
  );
  return (
    <div className="finding">
      <h3>
        {FINDING[f.type] ?? f.type}
        <span className={`sev ${f.severity}`}>{f.severity}</span>
        {f.status === "exempted" && <span className="flag">exempted</span>}
      </h3>
      <p className="hint">{FINDING_HINT[f.type]}</p>
      <table>
        <tbody>
          {rows.map(([k, v]) => {
            const full = `${f.type}.${k}`;
            const isCited = cited.has(full);
            return (
              <tr key={k} id={`ev-${full}`} className={`${isCited ? "cited" : ""}${hoverKey === full ? " lit" : ""}`}>
                <th scope="row">
                  {keyLabel(k)}
                  {isCited && <span className="cited-mark"> cited</span>}
                </th>
                <td>{valueLabel(k, v)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Reassign({ itemId, onDone }: { itemId: string; onDone: (name: string) => void }) {
  const [q, setQ] = useState("");
  const [people, setPeople] = useState<Person[]>([]);
  const [pending, setPending] = useState<{ person: Person; warnings: string[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (q.trim().length < 2) return setPeople([]);
    const t = window.setTimeout(() => void api.people(q).then(setPeople).catch(() => setPeople([])), 200);
    return () => window.clearTimeout(t);
  }, [q]);

  const go = async (person: Person, force = false) => {
    setErr(null);
    try {
      await api.reassign(itemId, person._id, force);
      onDone(person.displayName);
    } catch (e) {
      if (e instanceof ApiError && e.code === "likely_wrong_approver") setPending({ person, warnings: (e.body.warnings as string[]) ?? [] });
      else setErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="reassign">
      <label>
        Reassign to
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people by name or email" autoFocus />
      </label>
      {pending ? (
        <div className="warn">
          <p>
            <strong>{pending.person.displayName} looks like the wrong approver.</strong> {pending.warnings.map((w) => WARNING[w] ?? w).join(" ")}
          </p>
          <div className="buttons">
            <button onClick={() => void go(pending.person, true)}>Reassign anyway</button>
            <button className="quiet" onClick={() => setPending(null)}>
              Choose someone else
            </button>
          </div>
        </div>
      ) : (
        <ul className="people">
          {people.map((p) => (
            <li key={p._id}>
              <button onClick={() => void go(p)}>
                <strong>{p.displayName}</strong> <span>{[p.department, p.email].filter(Boolean).join(", ")}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {err && <p className="err">{err}</p>}
    </div>
  );
}
