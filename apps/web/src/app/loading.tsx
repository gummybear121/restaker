/** Shown while a page waits for the API (the checker and node health read the mirror node first). */
export default function Loading() {
  return (
    <main aria-busy="true">
      <p className="muted" role="status">
        Loading…
      </p>
    </main>
  );
}
