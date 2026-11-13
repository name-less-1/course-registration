import Link from "next/link";

export const metadata = { title: "Not found" };

export default function NotFound() {
  return (
    <div className="mx-auto max-w-md py-16">
      <p className="label">404 · no such page</p>
      <h1 className="mt-3 text-display font-medium text-fg">
        There is no such page
      </h1>
      <p className="mt-3 text-body leading-relaxed text-muted">
        A section that has been deleted, an id that was never valid, a link that lost a
        character, or a page this account cannot open — the answer is the same for all of
        them, and it is this page.
      </p>
      <div className="mt-6 flex items-center gap-4">
        <Link
          href="/"
          className="inline-flex h-8 items-center rounded-[3px] bg-accent px-3 text-caption font-medium text-bg transition-opacity hover:opacity-90"
        >
          Open the catalogue
        </Link>
      </div>
    </div>
  );
}
