import Link from "next/link";
import type { Health } from "@/lib/catalogue";

/**
 * An unreachable API is a state, not an empty catalogue. Rendering "0 sections" would be
 * a lie that looks exactly like data, so the panel says what is broken instead.
 */
export function Unreachable({
  health,
  what = "The catalogue",
  retryHref = "/",
}: {
  health: Health | null;
  what?: string;
  retryHref?: string;
}) {
  const row = "flex items-center justify-between py-2";
  return (
    <div className="mx-auto max-w-xl rounded-md border border-line bg-surface p-6">
      <h1 className="text-[15px] font-medium">{what} could not load</h1>
      <p className="mt-2 text-[13px] text-muted">
        The API did not answer, so there is nothing truthful to show here. This is not an
        empty result — retrying is the only honest option.
      </p>

      <dl className="mt-4 divide-y divide-line border-y border-line text-[12px]">
        <div className={row}>
          <dt className="text-muted">API</dt>
          <dd className={health ? "num text-avail" : "num text-full"}>
            {health ? "reachable" : "unreachable"}
          </dd>
        </div>
        <div className={row}>
          <dt className="text-muted">MongoDB</dt>
          <dd className="num text-fg">{health?.mongo ?? "unknown"}</dd>
        </div>
        <div className={row}>
          <dt className="text-muted">Redis</dt>
          <dd className="num text-fg">{health?.redis ?? "unknown"}</dd>
        </div>
      </dl>

      <div className="mt-4 flex items-center gap-3">
        <Link
          href={retryHref}
          className="rounded-sm border border-accent/50 bg-accent/10 px-3 py-1.5 text-[12px] text-accent hover:bg-accent/20"
        >
          Retry
        </Link>
        <Link href="/status" className="text-[12px] text-muted hover:text-fg">
          Open status →
        </Link>
      </div>
    </div>
  );
}
