import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, setActingAs, type Campaign, type Decision, type Metrics, type Reviewer, type ReviewItem } from "./api";
import { ItemPanel } from "./ItemPanel";
import { Health, Remediation } from "./Views";
import { FINDING, REC, plural, severityOfScore } from "./labels";

type View = "review" | "health" | "remediation";

export function App({ signOut }: { signOut?: () => void }) {
  const [campaign, setCampaign] = useState<Campaign | null>(null);
  const [reviewers, setReviewers] = useState<Reviewer[]>([]);
  const [actingAs, setActing] = useState<string | null>(null);
  const [view, setView] = useState<View>("review");
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [next, setNext] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLOListElement>(null);

  // campaign + reviewers
  useEffect(() => {
    api
      .campaigns()
      .then(async (cs) => {
        const c = cs[0] ?? null;
        setCampaign(c);
        if (c) {
          const rs = await api.reviewers(c._id);
          setReviewers(rs);
          setActing(rs.find((r) => r.reviewerId !== "unassigned")?.reviewerId ?? null);
        }
      })
      .catch((e: Error) => setError(`Couldn't reach the Attest API: ${e.message}. Is \`npm run demo\` running?`));
  }, []);

  const refreshReviewers = useCallback(() => {
    if (campaign) void api.reviewers(campaign._id).then(setReviewers);
  }, [campaign]);

  // queue for the person we're acting as
  useEffect(() => {
    if (!campaign || !actingAs) return;
    setActingAs(actingAs);
    setLoading(true);
    setSelected(null);
    api
      .queue(campaign._id, actingAs)
      .then((q) => {
        setItems(q.items);
        setNext(q.next);
        setSelected(q.items[0]?._id ?? null);
      })
      .finally(() => setLoading(false));
  }, [campaign, actingAs]);

  const loadMore = async () => {
    if (!campaign || !actingAs || !next) return;
    const q = await api.queue(campaign._id, actingAs, next);
    setItems((xs) => [...xs, ...q.items]);
    setNext(q.next);
  };

  const flash = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 3200);
  };

  /** Removes an item from the queue and moves to the next one. */
  const resolve = (id: string, msg: string) => {
    const i = items.findIndex((x) => x._id === id);
    const rest = items.filter((x) => x._id !== id);
    setItems(rest);
    setSelected(rest[Math.min(i, rest.length - 1)]?._id ?? null);
    flash(msg);
    refreshReviewers();
  };

  // keyboard: ↑/↓ to move
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (view !== "review" || e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.target as HTMLElement).closest("input, textarea, select, button[aria-expanded='true']")) return;
      const i = items.findIndex((x) => x._id === selected);
      // Arrows only: K / R / D are the decision keys.
      const move = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      if (!move) return;
      e.preventDefault();
      const nextItem = items[Math.max(0, Math.min(items.length - 1, i + move))];
      if (nextItem) setSelected(nextItem._id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, selected, view]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-id="${selected}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const me = reviewers.find((r) => r.reviewerId === actingAs);
  const firstRoutine = items.findIndex((x) => x.priority === "routine");

  if (error) return <main className="fatal">{error}</main>;
  if (!campaign) return <main className="fatal">Loading the campaign…</main>;

  return (
    <div className="shell">
      <aside className="rail">
        <div className="brand">
          <svg viewBox="0 0 32 32" aria-hidden="true">
            <rect width="32" height="32" rx="7" />
            <path d="M9 16.5l4.5 4.5L23 11.5" />
          </svg>
          Attest
        </div>
        <CampaignSummary campaign={campaign} />
        <nav className="views" aria-label="Views">
          {(
            [
              ["review", "Review queue"],
              ["health", "Campaign health"],
              ["remediation", "Remediation"],
            ] as const
          ).map(([v, label]) => (
            <button key={v} className={view === v ? "on" : ""} aria-current={view === v ? "page" : undefined} onClick={() => setView(v)}>
              {label}
            </button>
          ))}
        </nav>
        <label className="acting">
          <span>Reviewing as</span>
          <select value={actingAs ?? ""} onChange={(e) => setActing(e.target.value)}>
            {reviewers.map((r) => (
              <option key={r.reviewerId} value={r.reviewerId}>
                {r.name}
                {r.attentionPending > 0 ? `: ${r.attentionPending} need attention` : `: ${r.pending} pending`}
              </option>
            ))}
          </select>
          <small>{signOut ? "You review on this person's behalf: decisions are recorded as theirs." : "A demo stand-in for sign-in: pick any reviewer to see their queue."}</small>
        </label>
        {signOut && (
          <button className="signout" onClick={signOut}>
            Sign out
          </button>
        )}
      </aside>

      {view === "review" ? (
        <>
          <section className="queue" aria-label="Review queue">
            <header className="queue-head">
              <h1>{me?.reviewerId === "unassigned" ? "Unassigned items" : `${me?.name ?? "Reviewer"}'s queue`}</h1>
              {me && (
                <p>
                  {me.attentionPending > 0
                    ? `${plural(me.attentionPending, "item")} need${me.attentionPending === 1 ? "s" : ""} a careful look, then ${plural(me.pending - me.attentionPending, "routine item")}.`
                    : `${plural(me.pending, "routine item")} left: none with risk findings.`}
                </p>
              )}
            </header>
            {loading ? (
              <p className="empty">Loading…</p>
            ) : items.length === 0 ? (
              <p className="empty">Nothing left to review. Pick another reviewer to keep going.</p>
            ) : (
              <ol className="rows" ref={listRef}>
                {items.map((it, i) => (
                  <li key={it._id} data-id={it._id}>
                    {i === 0 && it.priority === "attention" && <div className="divider">Needs attention</div>}
                    {i === firstRoutine && (
                      <div className="divider routine">Routine: no findings above low risk</div>
                    )}
                    <QueueRow item={it} selected={it._id === selected} onSelect={() => setSelected(it._id)} />
                  </li>
                ))}
                {next && (
                  <li>
                    <button className="more" onClick={() => void loadMore()}>
                      Show more
                    </button>
                  </li>
                )}
              </ol>
            )}
          </section>
          <section className="detail" aria-label="Selected item">
            {selected ? (
              <ItemPanel
                key={selected}
                itemId={selected}
                canDecide={actingAs !== "unassigned"}
                onDecided={(id: string, d: Decision, task: boolean, exempted: boolean) =>
                  resolve(
                    id,
                    exempted
                      ? "Kept with an exemption. The conflict comes back for review when it ends."
                      : `${d === "keep" ? "Kept" : d === "revoke" ? "Revoked" : "Downscoped"}${task ? ". Remediation task created." : "."}`,
                  )
                }
                onReassigned={(id: string, name: string) => resolve(id, `Reassigned to ${name}.`)}
              />
            ) : (
              <p className="empty">Select an item to see its evidence.</p>
            )}
          </section>
        </>
      ) : view === "health" ? (
        <Health campaign={campaign} reviewers={reviewers} />
      ) : (
        <Remediation />
      )}

      <div className="toast" role="status" aria-live="polite">
        {toast}
      </div>
    </div>
  );
}

function CampaignSummary({ campaign }: { campaign: Campaign }) {
  const [m, setM] = useState<Metrics | null>(null);
  useEffect(() => {
    const load = () => void api.metrics(campaign._id).then(setM);
    load();
    const t = window.setInterval(load, 5000);
    return () => window.clearInterval(t);
  }, [campaign._id]);
  const days = Math.ceil((Date.parse(campaign.dueAt) - Date.now()) / 864e5);
  const done = m ? m.items.decided / Math.max(1, m.items.total) : 0;
  return (
    <div className="campaign">
      <h2>{campaign.name}</h2>
      <p>{days >= 0 ? `Due in ${plural(days, "day")}` : `${plural(-days, "day")} overdue`}</p>
      {m && (
        <>
          <div className="progress" role="progressbar" aria-valuenow={Math.round(done * 100)} aria-valuemin={0} aria-valuemax={100} aria-label="Campaign progress">
            <span style={{ width: `${Math.max(done * 100, done > 0 ? 1 : 0)}%` }} />
          </div>
          <p className="fine">
            {m.items.decided.toLocaleString()} of {m.items.total.toLocaleString()} decided. {m.items.attentionPending.toLocaleString()} risky items still open.
          </p>
        </>
      )}
    </div>
  );
}

function QueueRow({ item, selected, onSelect }: { item: ReviewItem; selected: boolean; onSelect: () => void }) {
  const sev = severityOfScore(item.riskScore);
  const rec = item.recommendation.value;
  const primary = useMemo(() => item.findingTypes.map((t) => FINDING[t] ?? t), [item.findingTypes]);
  return (
    <button className={`row${selected ? " sel" : ""}`} aria-pressed={selected} onClick={onSelect}>
      <span className={`sev ${sev ?? "none"}`}>{sev ?? "none"}</span>
      <span className="who">
        <strong>{item.display.identityName}</strong>
        <span>
          {item.display.entitlementName} in {item.display.appName}
        </span>
      </span>
      <span className="why">{primary.length > 0 ? primary.join(", ") : "No findings"}</span>
      <span className={`rec ${rec}`}>{REC[rec]}</span>
    </button>
  );
}
