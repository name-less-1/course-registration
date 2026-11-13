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
  const row = "flex items-center justify-between gap-4 py-2";
  return (
    <div className="mx-auto max-w-xl">
      <p className="label">Unreachable · not empty</p>
      <h1 className="mt-2 text-head font-medium text-fg">{what} could not load</h1>
      <p className="mt-2 max-w-lg text-body leading-relaxed text-muted">
        The API did not answer, so there is nothing truthful to show here. This is not an
        empty result — retrying is the only honest option.
      </p>

      <dl className="mt-5 divide-y divide-line border-y border-line text-caption">
        <div className={row}>
          <dt className="label">API</dt>
          <dd className={`num ${health ? "text-avail" : "text-full"}`}>
            {health ? "reachable" : "unreachable"}
          </dd>
        </div>
        <div className={row}>
          <dt className="label">MongoDB</dt>
          <dd className="num text-fg">{health?.mongo ?? "unknown"}</dd>
        </div>
        <div className={row}>
          <dt className="label">Redis</dt>
          <dd className="num text-fg">{health?.redis ?? "unknown"}</dd>
        </div>
      </dl>

      <div className="mt-5 flex items-center gap-4">
        <Link
          href={retryHref}
          className="inline-flex h-8 items-center rounded-[3px] bg-accent px-3 text-caption font-medium text-bg transition-opacity hover:opacity-90"
        >
          Retry
        </Link>
        <Link href="/status" className="text-caption text-muted hover:text-fg">
          Open status →
        </Link>
      </div>
    </div>
  );
}
