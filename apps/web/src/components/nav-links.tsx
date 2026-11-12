"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { Role } from "@/lib/types";

const LINKS = [
  { href: "/", label: "Catalogue" },
  { href: "/schedule", label: "My week" },
  // The status page is the operator's view: it must not appear as a student destination.
  { href: "/status", label: "Status", adminOnly: true },
];

/**
 * Tabs, not links: every destination is the same height as the bar it sits in, and the
 * active one is marked by a 2px rule on the shell's border rather than a colour. Colour
 * on a nav item would spend the accent on decoration and compete with the seat states.
 */
export function NavLinks({ role }: { role?: Role | null }) {
  const pathname = usePathname();
  const links = LINKS.filter((link) => !link.adminOnly || role === "admin");

  return (
    <nav aria-label="Sections" className="flex items-stretch overflow-x-auto">
      {links.map((link) => {
        const active =
          link.href === "/" ? pathname === "/" : pathname.startsWith(link.href);
        return (
          <Link
            key={link.href}
            href={link.href}
            aria-current={active ? "page" : undefined}
            className={`relative flex h-8 shrink-0 items-center px-3 text-body transition-colors sm:h-14 ${
              active ? "text-fg" : "text-muted hover:text-fg"
            }`}
          >
            {link.label}
            {active && (
              <span
                aria-hidden
                className="absolute inset-x-0 bottom-0 h-0.5 bg-fg"
              />
            )}
          </Link>
        );
      })}
    </nav>
  );
}
