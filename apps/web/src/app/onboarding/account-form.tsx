/** Step 1's input: the same account field as the checker, submitted to /onboarding. */
export function AccountForm({ value = "" }: { value?: string }) {
  return (
    <form action="/onboarding" method="get" className="inline-form">
      <label>
        Hedera account ID (mainnet)
        <input
          name="account"
          defaultValue={value}
          placeholder="0.0.1234"
          autoComplete="off"
          spellCheck={false}
          title="The 0.0.x form, for example 0.0.1234"
          required
          pattern="0\.0\.[1-9][0-9]{0,18}"
        />
      </label>
      <button type="submit">Check</button>
    </form>
  );
}
