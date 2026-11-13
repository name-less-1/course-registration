import Link from "next/link";

const FACTS = [
  {
    title: "A seat exists when the server says so",
    detail:
      "The claim is decided by one conditional write, not by whatever count your browser last saw.",
  },
  {
    title: "Your week is built from real section times",
    detail: "Clashes are computed from the days and hours on each section, before you claim.",
  },
  {
    title: "Full, paused and signed-out are different states",
    detail: "A full section and a seat gate that cannot answer are never shown the same way.",
  },
];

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
    <div className="mx-auto grid max-w-[980px] gap-10 py-8 lg:grid-cols-[minmax(0,1fr)_380px] lg:items-center lg:gap-16 lg:py-14">
      <section className="order-2 min-w-0 lg:order-1">
        <p className="label">SeatLock · sign-in</p>
        <h1 className="mt-3 max-w-md text-display font-medium text-fg">{title}</h1>
        <p className="mt-3 max-w-md text-body leading-relaxed text-muted">{lede}</p>

        <ul className="mt-10 max-w-md divide-y divide-line border-y border-line">
          {FACTS.map((fact, index) => (
            <li key={fact.title} className="grid grid-cols-[26px_minmax(0,1fr)] gap-3 py-3.5">
              <span className="num pt-px text-micro text-muted">
                {String(index + 1).padStart(2, "0")}
              </span>
              <div>
                <p className="text-body text-fg">{fact.title}</p>
                <p className="mt-1 text-caption leading-relaxed text-muted">{fact.detail}</p>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="order-1 min-w-0 lg:order-2">
        <div className="panel p-5">{children}</div>
        <p className="mt-3 text-center text-caption text-muted">{footer}</p>
        <p className="mt-6 text-center text-caption text-muted">
          <Link href="/" className="hover:text-fg">
            ← Back to the catalogue
          </Link>
        </p>
      </section>
    </div>
  );
}
