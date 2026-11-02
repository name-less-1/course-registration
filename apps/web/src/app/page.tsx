const versions = [
  { name: "V0", strategy: "read → check → write", outcome: "54 winners on 1 seat" },
  { name: "V1", strategy: "multi-doc transaction", outcome: "1 winner, 0 oversell" },
  { name: "V1b", strategy: "atomic guard", outcome: "not built yet" },
  { name: "V2", strategy: "Redis admission gate", outcome: "not built yet" },
];

export default function Home() {
  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center gap-10 px-6 py-16 font-sans">
      <header className="space-y-3">
        <h1 className="text-4xl font-semibold tracking-tight">SeatLock</h1>
        <p className="text-lg text-neutral-600 dark:text-neutral-400">
          A course-registration claim path that cannot oversell a seat — and the
          measurements that prove it.
        </p>
      </header>

      <table className="w-full border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-neutral-300 dark:border-neutral-700">
            <th className="py-2 pr-4 font-medium">Version</th>
            <th className="py-2 pr-4 font-medium">Strategy</th>
            <th className="py-2 font-medium">Measured outcome</th>
          </tr>
        </thead>
        <tbody>
          {versions.map((v) => (
            <tr
              key={v.name}
              className="border-b border-neutral-200 dark:border-neutral-800"
            >
              <td className="py-2 pr-4 font-mono">{v.name}</td>
              <td className="py-2 pr-4 text-neutral-600 dark:text-neutral-400">
                {v.strategy}
              </td>
              <td className="py-2">{v.outcome}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <section className="space-y-2 text-sm text-neutral-600 dark:text-neutral-400">
        <p>
          The UI is the next slice: it lands once the claim contract stops
          moving, after V1b. The API is complete and measured — see{" "}
          <code className="font-mono">docs/report/</code>.
        </p>
        <p>
          API health:{" "}
          <a
            className="underline decoration-neutral-400 underline-offset-2"
            href="http://localhost:3001/api/v1/health"
          >
            localhost:3001/api/v1/health
          </a>
        </p>
      </section>
    </main>
  );
}
