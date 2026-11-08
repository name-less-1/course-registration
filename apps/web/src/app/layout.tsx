import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { TopBar } from "@/components/top-bar";
import { currentTerm, type Health } from "@/lib/catalogue";
import { getSession, serverFetch } from "@/lib/session";
import type { Term } from "@/lib/types";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: {
    default: "SeatLock — course registration",
    template: "%s · SeatLock",
  },
  description:
    "Course registration that cannot oversell a seat: four claim strategies, measured.",
};

/**
 * Applied before first paint so the stored theme never flashes. It runs ahead of the
 * React tree, which is the only way to avoid a dark-to-light jump on a dark default.
 */
const THEME_SCRIPT = `(function(){try{var t=localStorage.getItem("seatlock-theme");document.documentElement.dataset.theme=t==="light"?"light":"dark";}catch(e){document.documentElement.dataset.theme="dark";}})();`;

/**
 * The strategy the API is running, in words.
 *
 * `SEAT_STRATEGY` values are internal identifiers; "v1b" on a footer tells a student nothing
 * and reads like a build number that escaped. The deployment is worth stating — which claim
 * path is answering is the whole point of this project — so it is stated in English.
 */
const STRATEGY_LABELS: Record<string, string> = {
  v0: "naive claim",
  v1: "transactional",
  v1b: "atomic guard",
  v2: "redis-gated",
};

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const [user, terms, health] = await Promise.all([
    getSession(),
    serverFetch<Term[]>("/terms"),
    serverFetch<Health>("/health"),
  ]);

  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body
        className={`${geistSans.variable} ${geistMono.variable} flex min-h-screen flex-col antialiased`}
      >
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:rounded-sm focus:bg-surface focus:px-3 focus:py-2 focus:text-[13px] focus:text-fg"
        >
          Skip to content
        </a>

        <TopBar user={user} term={currentTerm(terms)} health={health} />

        <main
          id="main"
          className="mx-auto w-full max-w-[1400px] flex-1 px-4 py-6 lg:px-6"
        >
          {children}
        </main>

        <footer className="mx-auto w-full max-w-[1400px] border-t border-line px-4 py-4 lg:px-6">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted">
            <span>Seat counts refresh every 5&nbsp;s</span>
            <span aria-hidden>·</span>
            <span>Claims carry an idempotency key</span>
            <span aria-hidden>·</span>
            <span className="num">
              {health
                ? (STRATEGY_LABELS[health.strategy ?? ""] ?? health.strategy ?? "unknown")
                : "api unreachable"}
            </span>
          </p>
        </footer>
      </body>
    </html>
  );
}
