import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { formatClosing, seatState, type Health } from "@/lib/catalogue";
import { getSession, serverFetch } from "@/lib/session";
import type { Section, Term } from "@/lib/types";

export const metadata = { title: "Status" };

const VERSIONS = [
  {
    name: "V0",
    strategy: "read → check → write",
    measured: "54 winners on 1 seat",
    verdict: "control — oversells by design",
    tone: "text-full",
    edge: "border-full",
  },
  {
    name: "V1",
    strategy: "multi-document transaction",
    measured: "1 winner · oversell 0 · p99 13.5 s",
    verdict: "GO — correctness reference",
    tone: "text-avail",
    edge: "border-avail",
  },
  {
    name: "V1b",
    strategy: "atomic guard on one document",
    measured: "1 winner · oversell 0 · p99 125 ms",
    verdict: "GO — leak repaired 3.2 s after a crash",
    tone: "text-avail",
    edge: "border-avail",
  },
  {
    name: "V2a",
    strategy: "Redis seat gate, fail-open",
    measured: "oversell 0 · p99 2.8 s on the ramp · 12 ms on a 10-minute soak",
    verdict: "GO — gate bypassed when Redis dies, V1b's guard still the ceiling",
    tone: "text-avail",
    edge: "border-avail",
  },
  {
    name: "V2b",
    strategy: "Redis seat gate, fail-closed → 503",
    measured: "Redis stopped mid-flight: 5/5 shed, 0 written, resumes on restart",
    verdict: "GO — sheds rather than guesses, and says so in /health",
    tone: "text-avail",
    edge: "border-avail",
  },
];

function Row({ label, value, tone = "text-fg" }: { label: string; value: string; tone?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-line py-2 last:border-b-0">
      <dt className="text-caption text-muted">{label}</dt>
      <dd className={`num text-caption ${tone}`}>{value}</dd>
    </div>
  );
}

/**
 * The repair loop, as the API reports it. "Drift 0" alone would be a claim; "drift 0 at the
 * last pass, 30 s ago" is evidence, which is the difference this page exists to make.
 */
function repairLoop(health: Health | null): {
  value: string;
  tone: string;
  drift: number | null;
} {
  const reconcile = health?.reconcile;
  if (!reconcile) return { value: "unknown", tone: "text-muted", drift: null };
  const every = `${Math.round(reconcile.intervalMs / 1000)}s`;
  if (!reconcile.last)
    return { value: `${every} · no pass yet`, tone: "text-paused", drift: null };

  const drift = reconcile.last.seatsBookedDrift + reconcile.last.redisDrift;
  return {
    value: `${every} · last ${reconcile.last.mode} ${reconcile.last.durationMs} ms · drift ${drift}`,
    tone: drift === 0 ? "text-avail" : "text-low",
    drift,
  };
}

export default async function StatusPage() {
  // The control panel, not a page. Signed-out visitors are sent to the form; anyone who
  // is signed in without the role gets a 404 rather than a confirmation that this surface
  // exists. Hiding the nav link alone would still leave a bookmark to the instrumentation.
  const user = await getSession();
  if (!user) redirect(`/login?next=${encodeURIComponent("/status")}`);
  if (user.role !== "admin") notFound();

  const [health, terms, sections] = await Promise.all([
    serverFetch<Health>("/health"),
    serverFetch<Term[]>("/terms"),
    serverFetch<Section[]>("/sections"),
  ]);

  const term = terms?.[0] ?? null;
  const capacity = (sections ?? []).reduce((sum, s) => sum + s.capacity, 0);
  const booked = (sections ?? []).reduce((sum, s) => sum + s.seatsBooked, 0);
  const hot = (sections ?? []).filter((s) => s.hot).length;
  const full = (sections ?? []).filter((s) => seatState(s.available) === "full").length;
  const utilisation = capacity
    ? `${((booked / capacity) * 100).toFixed(1)}%`
    : "—";
  const repair = repairLoop(health);

  return (
    <div className="space-y-8">
      <header className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-4">
        <div>
          <p className="label">Operations · {term?.name ?? "no term"}</p>
          <h1 className="mt-2 text-display font-medium text-fg">Status</h1>
          <p className="mt-2 max-w-2xl text-body leading-relaxed text-muted">
            What this deployment is running, what has actually been measured, and what has
            not. The two are kept apart on purpose.
          </p>
        </div>
        <dl className="flex gap-8">
          <div>
            <dt className="label">Sections</dt>
            <dd className="num mt-1.5 text-head leading-none">
              {sections ? sections.length : "—"}
            </dd>
          </div>
          <div>
            <dt className="label">Seats taken</dt>
            <dd className="num mt-1.5 text-head leading-none">
              {sections ? booked : "—"}
            </dd>
          </div>
          <div>
            <dt className="label">Drift</dt>
            <dd
              className={`num mt-1.5 text-head leading-none ${
                repair.drift === null
                  ? "text-muted"
                  : repair.drift === 0
                    ? "text-avail"
                    : "text-low"
              }`}
            >
              {repair.drift ?? "—"}
            </dd>
          </div>
        </dl>
      </header>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <section className="panel p-4">
          <h2 className="label mb-2">This process</h2>
          <dl>
            <Row
              label="API"
              value={health ? "reachable" : "unreachable"}
              tone={health ? "text-avail" : "text-full"}
            />
            <Row label="Strategy" value={health?.strategy ?? "unknown"} />
            <Row
              label="Seat gate"
              value={
                health?.gate === "not-used" || !health?.gate
                  ? "not used"
                  : `${health.gate.state}${health.gate.mode ? ` · fail-${health.gate.mode}` : ""}`
              }
              tone={
                health?.gate && health.gate !== "not-used"
                  ? health.gate.state === "shedding"
                    ? "text-paused"
                    : health.gate.state === "bypassed"
                      ? "text-low"
                      : "text-avail"
                  : "text-fg"
              }
            />
            <Row
              label="MongoDB"
              value={health?.mongo ?? "unknown"}
              tone={health?.mongo === "ok" ? "text-avail" : "text-full"}
            />
            <Row
              label="Repair loop"
              value={repair.value}
              tone={health ? repair.tone : "text-muted"}
            />
            <Row
              label="Redis"
              value={health?.redis ?? "unknown"}
              tone={health?.redis === "ok" ? "text-avail" : "text-full"}
            />
            <Row label="Overall" value={health?.status ?? "unknown"} />
          </dl>

          <div className="mt-3 flex flex-wrap gap-4 text-caption">
            <a href="/api/v1/health" className="text-accent hover:underline">
              /api/v1/health
            </a>
            <a href="/api/v1/metrics" className="text-accent hover:underline">
              /api/v1/metrics
            </a>
          </div>
        </section>

        <section className="panel p-4">
          <h2 className="label mb-2">Catalogue</h2>
          <dl>
            <Row label="Term" value={term?.name ?? "none"} />
            <Row
              label="Window"
              value={term ? `${term.state} · ${formatClosing(term)}` : "—"}
              tone={
                term?.state === "open"
                  ? "text-avail"
                  : term?.state === "upcoming"
                    ? "text-low"
                    : "text-muted"
              }
            />
            <Row label="Sections" value={sections ? String(sections.length) : "unreachable"} />
            <Row
              label="Seats"
              value={sections ? `${booked} / ${capacity.toLocaleString("en-GB")}` : "—"}
            />
            <Row label="Utilisation" value={utilisation} />
            <Row label="High demand" value={sections ? String(hot) : "—"} />
            <Row label="Full sections" value={sections ? String(full) : "—"} />
          </dl>
        </section>
      </div>

      <section aria-labelledby="versions-heading">
        <div className="mb-2 flex items-baseline justify-between gap-4">
          <h2 id="versions-heading" className="label">
            Claim strategies
          </h2>
          <span className="text-caption text-muted">gate = the invariant suite</span>
        </div>

        <div className="overflow-x-auto rounded-[4px] border border-line bg-surface">
          <table className="w-full min-w-[720px] border-collapse text-left">
            <thead>
              <tr className="border-b border-line bg-surface-2">
                <th className="label border-l-2 border-transparent px-3 py-2 font-medium">
                  Version
                </th>
                <th className="label px-3 py-2 font-medium">Strategy</th>
                <th className="label px-3 py-2 font-medium">Last measurement</th>
                <th className="label px-3 py-2 font-medium">Verdict</th>
              </tr>
            </thead>
            <tbody>
              {VERSIONS.map((v) => (
                <tr key={v.name} className="border-b border-line last:border-b-0">
                  <td className={`num border-l-2 ${v.edge} px-3 py-2.5 align-top text-body text-fg`}>
                    {v.name}
                  </td>
                  <td className="px-3 py-2.5 align-top text-caption text-muted">{v.strategy}</td>
                  <td className="num px-3 py-2.5 align-top text-caption text-fg">{v.measured}</td>
                  <td className={`px-3 py-2.5 align-top text-caption ${v.tone}`}>{v.verdict}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <p className="mt-3 max-w-3xl text-caption leading-relaxed text-muted">
          Measurements above come from the campaign in{" "}
          <span className="num">docs/report/</span>, recorded before the MongoDB port fix.
          They are being re-run on the current dataset; until then they describe the
          versions, not this process. V1b&apos;s accepted leak — a crash between the guard
          and the insert — is now bounded: the reconciler rebuilds the counter from{" "}
          <span className="num">registrations</span> at boot and every interval, and chaos
          #1 measured the repair at 3.2 s with zero oversell afterwards.
        </p>
      </section>

      <p className="text-caption text-muted">
        <Link href="/" className="text-accent hover:underline">
          ← Back to the catalogue
        </Link>
      </p>
    </div>
  );
}
