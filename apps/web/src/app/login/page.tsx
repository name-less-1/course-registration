import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthForm } from "@/components/auth-form";
import { AuthShell } from "@/components/auth-shell";
import { getSession } from "@/lib/session";

export const metadata = { title: "Sign in" };

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;
  const target = next && next.startsWith("/") ? next : "/";

  // Already signed in: the form would be a dead end.
  if (await getSession()) redirect(target);

  return (
    <AuthShell
      title="Sign in to claim a seat"
      lede="One account, one seat per section. Your registrations and your week follow the session, not the browser."
      footer={
        <>
          No account?{" "}
          <Link href="/signup" className="text-accent hover:underline">
            Create one
          </Link>
        </>
      }
    >
      <AuthForm mode="login" next={target} />
    </AuthShell>
  );
}
