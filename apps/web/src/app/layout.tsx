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
          className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:rounded-sm focus:bg-surface focus:px-3 focus:py-2 focus:text-body focus:text-fg"
        >
          Skip to content
        </a>

        <TopBar user={user} term={currentTerm(terms)} health={health} />

        <main
          id="main"
          className="mx-auto w-full max-w-[1400px] flex-1 px-4 py-5 lg:px-6 lg:py-6"
        >
          {children}
        </main>

        {/*
         * The footer states the two things a claim depends on and the one thing that
         * changes between deployments: how fresh the counts are, what makes a retry safe,
         * and which claim path is answering. Anything else here would be a link farm.
         */}
        <footer className="border-t border-line">
          <div className="mx-auto flex w-full max-w-[1400px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3.5 lg:px-6">
            <div className="flex items-center gap-2">
              <span className="label">Live</span>
              <span className="text-caption text-muted">
                seat counts refresh every <span className="num text-fg">5 s</span>
              </span>
            </div>

            <span aria-hidden className="hidden h-3 w-px bg-line sm:block" />

            <div className="flex items-center gap-2">
              <span className="label">Retries</span>
              <span className="text-caption text-muted">
                claims carry an idempotency key
              </span>
            </div>

            <div className="ml-auto flex items-center gap-2">
              <span className="label">Claim path</span>
              <span className="num text-caption text-fg">
                {health
                  ? (STRATEGY_LABELS[health.strategy ?? ""] ??
                    health.strategy ??
                    "unknown")
                  : "api unreachable"}
              </span>
            </div>
          </div>
        </footer>
      </body>
    </html>
  );
}
