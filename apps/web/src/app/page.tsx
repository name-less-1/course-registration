import { Catalogue } from "@/components/catalogue";
import { Unreachable } from "@/components/unreachable";
import { currentTerm, sectionsForTerm, type Health } from "@/lib/catalogue";
import { authedServerFetch, getSession, serverFetch } from "@/lib/session";
import type { Registration, Section, Term } from "@/lib/types";

export const metadata = { title: "Catalogue" };

/**
 * The catalogue is server-rendered so the first paint is real seats, not a skeleton.
 * Everything that changes without a navigation — counts, poll age, claim outcomes — is
 * owned by <Catalogue>, which is the only client component on this route.
 */
export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  const { q } = await searchParams;

  const [sections, terms, health, user] = await Promise.all([
    serverFetch<Section[]>("/sections"),
    serverFetch<Term[]>("/terms"),
    serverFetch<Health>("/health"),
    getSession(),
  ]);

  const term = currentTerm(terms);
  const rows = sections ? sectionsForTerm(sections, term) : null;

  const mine = user ? await authedServerFetch<Registration[]>("/registrations/mine") : null;
  const byId = new Map((rows ?? []).map((section) => [section.id, section]));
  const registered = (mine ?? [])
    .map((registration) => byId.get(String(registration.sectionId)))
    .filter((section): section is Section => Boolean(section));

  if (!rows) {
    return <Unreachable health={health} what="The catalogue" />;
  }

  return (
    <Catalogue
      initialSections={rows}
      initialRegistered={registered}
      term={term}
      signedIn={Boolean(user)}
      reachable
      initialQuery={q ?? ""}
    />
  );
}