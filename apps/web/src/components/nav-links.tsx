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

export function NavLinks({ role }: { role?: Role | null }) {
  const pathname = usePathname();
  const links = LINKS.filter((link) => !link.adminOnly || role === "admin");

  return (
    <nav aria-label="Sections" className="flex items-center gap-1 overflow-x-auto">
      {links.map((link) => {
        const active =
          link.href === "/" ? pathname === "/" : pathname.startsWith(link.href);
        return (
          <Link
            key={link.href}
            href={link.href}
            aria-current={active ? "page" : undefined}
            className={`relative flex h-8 shrink-0 items-center px-2.5 text-[12px] transition-colors sm:h-14 ${
              active ? "text-fg" : "text-muted hover:text-fg"
            }`}
          >
            {link.label}
            {active && (
              <span
                aria-hidden
                className="absolute inset-x-2 bottom-0 h-px bg-fg sm:-bottom-px"
              />
            )}
          </Link>
        );
      })}
    </nav>
  );
}
