import Link from "next/link";

/**
 * The two auth routes share a frame: a narrow form and, on wide screens, the three
 * facts a student actually needs before typing a password — what a seat means here.
 */
export function AuthShell({
  title,
  lede,
  children,
  footer,
}: {
  title: string;
  lede: string;
  children: React.ReactNode;
  footer: React.ReactNode;
}) {
  return (
    <div className="mx-auto grid max-w-4xl gap-10 py-6 lg:grid-cols-[minmax(0,1fr)_360px] lg:gap-16 lg:py-16">
      <section className="order-2 lg:order-1">
        <p className="text-[11px] uppercase tracking-[0.14em] text-muted">SeatLock</p>
        <h1 className="mt-2 text-[22px] font-medium tracking-tight">{title}</h1>
        <p className="mt-2 max-w-sm text-[13px] leading-relaxed text-muted">{lede}</p>

        <dl className="mt-8 max-w-sm divide-y divide-line border-y border-line">
          <div className="py-3">
            <dt className="text-[12px] text-fg">A seat exists when the server says so</dt>
            <dd className="mt-0.5 text-[12px] leading-relaxed text-muted">
              The claim is decided by one conditional write, not by whatever count your
              browser last saw.
            </dd>
          </div>
          <div className="py-3">
            <dt className="text-[12px] text-fg">Your week is built from real section times</dt>
            <dd className="mt-0.5 text-[12px] leading-relaxed text-muted">
              Clashes are computed from the days and hours on each section, before you claim.
            </dd>
          </div>
          <div className="py-3">
            <dt className="text-[12px] text-fg">Full, paused and signed-out are different states</dt>
            <dd className="mt-0.5 text-[12px] leading-relaxed text-muted">
              A full section and a seat gate that cannot answer are never shown the same
              way.
            </dd>
          </div>
        </dl>
      </section>

      <section className="order-1 lg:order-2">
        <div className="rounded-md border border-line bg-surface p-5">
          {children}
        </div>
        <p className="mt-3 text-center text-[12px] text-muted">{footer}</p>
        <p className="mt-6 text-center text-[11px] text-muted">
          <Link href="/" className="hover:text-fg">
            ← Back to the catalogue
          </Link>
        </p>
      </section>
    </div>
  );
}
