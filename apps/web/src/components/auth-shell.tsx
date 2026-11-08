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
    <div className="mx-auto grid max-w-[980px] gap-10 py-8 lg:grid-cols-[minmax(0,1fr)_380px] lg:items-center lg:gap-16 lg:py-20">
      <section className="order-2 min-w-0 lg:order-1">
        <p className="label">SeatLock</p>
        <h1 className="mt-2 max-w-md text-[30px] font-medium leading-[1.1] tracking-[-0.03em]">
          {title}
        </h1>
        <p className="mt-3 max-w-md text-[13px] leading-relaxed text-muted">{lede}</p>

        <ul className="mt-10 max-w-md divide-y divide-line border-y border-line">
          {FACTS.map((fact, index) => (
            <li
              key={fact.title}
              className="grid grid-cols-[26px_minmax(0,1fr)] gap-3 py-3.5"
            >
              <span className="num pt-px text-[10px] text-muted">
                {String(index + 1).padStart(2, "0")}
              </span>
              <div>
                <p className="text-[12px] text-fg">{fact.title}</p>
                <p className="mt-1 text-[11px] leading-relaxed text-muted">{fact.detail}</p>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="order-1 min-w-0 lg:order-2">
        <div className="panel p-5">{children}</div>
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
