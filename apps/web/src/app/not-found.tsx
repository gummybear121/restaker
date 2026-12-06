export const metadata = { title: "Not found · Restaker" };

export default function NotFound() {
  return (
    <main>
      <h1>Page not found</h1>
      <p>There is no page at this address.</p>
      <ul>
        <li>
          <a href="/">Check an account and see node health</a>
        </li>
        <li>
          <a href="/onboarding">Get started</a>
        </li>
        <li>
          <a href="/method">How Restaker decides (method)</a>
        </li>
        <li>
          <a href="/ledger">Ledger replay</a>
        </li>
      </ul>
    </main>
  );
}
