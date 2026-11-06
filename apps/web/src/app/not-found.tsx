import Link from "next/link";

export const metadata = { title: "Not found" };

export default function NotFound() {
  return (
    <div className="mx-auto max-w-md py-16">
      <p className="num text-[11px] uppercase tracking-[0.14em] text-muted">404</p>
      <h1 className="mt-2 text-[20px] font-medium tracking-tight">
        There is no such page
      </h1>
      <p className="mt-2 text-[13px] leading-relaxed text-muted">
        A section that has been deleted, an id that was never valid, or a link that lost a
        character — the API answers the same way for all three, and so does this page.
      </p>
      <div className="mt-5 flex items-center gap-3">
        <Link
          href="/"
          className="rounded-sm border border-accent/50 bg-accent/10 px-3 py-1.5 text-[12px] text-accent hover:bg-accent/20"
        >
          Open the catalogue
        </Link>
        <Link href="/status" className="text-[12px] text-muted hover:text-fg">
          Status →
        </Link>
      </div>
    </div>
  );
}
