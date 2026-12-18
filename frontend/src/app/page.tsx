import { redirect, RedirectType } from "next/navigation";
import { getSession } from "@/app/lib/serverToken";

export default async function Home() {
  const sessionData = await getSession();

  // Datasets is the landing page for signed-in users.
  if (sessionData) {
    redirect("/datasets", RedirectType.replace);
  }

  return (
    <main className="signin-page d-flex justify-content-center align-items-center py-5">
      <div className="signin-content text-center">
        <h1>Sign in to access datasets</h1>
        <p className="mt-4">
          You need to be signed in to see and download datasets. Use{" "}
          <strong>Login</strong> at the top of the page.
        </p>
      </div>
    </main>
  );
}
