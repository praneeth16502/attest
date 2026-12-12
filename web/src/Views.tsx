import { useEffect, useState } from "react";
import { api, type Campaign, type Metrics, type RemediationTask, type Reviewer } from "./api";
import { plural } from "./labels";

const pct = (x: number | null) => (x === null ? "no decisions yet" : `${Math.round(x * 100)}%`);

export function Health({ campaign, reviewers }: { campaign: Campaign; reviewers: Reviewer[] }) {
  const [m, setM] = useState<Metrics | null>(null);
  useEffect(() => void api.metrics(campaign._id).then(setM), [campaign._id]);
  if (!m) return <section className="page">Loading…</section>;

  const measures: [string, string, string, boolean][] = [
    ["Decided", `${m.items.decided.toLocaleString()} of ${m.items.total.toLocaleString()}`, "Items with a keep, revoke or downscope.", false],
    ["Risky items still open", m.items.attentionPending.toLocaleString(), "Items with a medium or worse finding that nobody has decided yet.", m.items.attentionPending > 0],
    ["Rubber-stamp rate", pct(m.rubberStampRate), "Keeps decided in under 3 seconds, or without opening the item.", (m.rubberStampRate ?? 0) > 0.2],
    ["Disagreement with the recommendation", pct(m.disagreementRate), "High is fine if reviewers know better; worth a look either way.", false],
    ["SoD conflicts kept without an exemption", m.sodCertifiedWithoutExemption.toLocaleString(), "Kept with no reason and no end date.", m.sodCertifiedWithoutExemption > 0],
    ["Median time per decision", m.medianSecondsPerDecision === null ? "no decisions yet" : `${m.medianSecondsPerDecision} s`, "From opening an item to deciding it.", false],
    ["Unassigned", m.items.unassigned.toLocaleString(), "Nobody suitable could be found; reassign these.", m.items.unassigned > 0],
    ["Overdue", m.overdueItems.toLocaleString(), "Pending items past the due date.", m.overdueItems > 0],
  ];

  return (
    <section className="page" aria-label="Campaign health">
      <h1>Is this review being done properly?</h1>
      <p className="lede">
        {campaign.name}: {plural(m.items.total, "item")} across {plural(m.reviewers, "reviewer")}. These numbers update as people decide.
      </p>
      <dl className="measures">
        {measures.map(([label, value, help, flag]) => (
          <div key={label} className={flag ? "flag" : ""}>
            <dt>{label}</dt>
            <dd>
              <span className="value">{value}</span>
              <span className="help">{help}</span>
            </dd>
          </div>
        ))}
      </dl>
      <h2>Reviewers with the most risk left</h2>
      <table className="grid">
        <thead>
          <tr>
            <th scope="col">Reviewer</th>
            <th scope="col">Team</th>
            <th scope="col" className="num">
              Need attention
            </th>
            <th scope="col" className="num">
              Pending
            </th>
          </tr>
        </thead>
        <tbody>
          {reviewers.slice(0, 15).map((r) => (
            <tr key={r.reviewerId}>
              <td>{r.name}</td>
              <td>{r.department ?? ""}</td>
              <td className="num">{r.attentionPending.toLocaleString()}</td>
              <td className="num">{r.pending.toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function Remediation() {
  const [tasks, setTasks] = useState<RemediationTask[] | null>(null);
  useEffect(() => void api.remediation().then(setTasks), []);
  return (
    <section className="page" aria-label="Remediation">
      <h1>What would be removed</h1>
      <p className="lede">Every revoke or downscope becomes a task. Attest describes the change; it doesn't make it in the source app.</p>
      {!tasks ? (
        <p>Loading…</p>
      ) : tasks.length === 0 ? (
        <p className="empty-inline">No tasks yet. Revoke or downscope an item in the review queue and it shows up here.</p>
      ) : (
        <ol className="tasks">
          {tasks.map((t) => (
            <li key={t._id}>
              <span className={`rec ${t.action}`}>{t.action === "revoke" ? "Revoke" : "Downscope"}</span>
              <span>{t.dryRunPlan}</span>
              <time dateTime={t.createdAt}>{new Date(t.createdAt).toLocaleTimeString(undefined, { timeStyle: "short" })}</time>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
