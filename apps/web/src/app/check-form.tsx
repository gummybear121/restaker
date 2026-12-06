export function CheckForm({ value = "" }: { value?: string }) {
  return (
    <form action="/check" method="get" className="inline-form">
      <label>
        Hedera account ID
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
      <button type="submit">
        Check
        <svg className="arrow" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path
            d="M3 8h9.5M8.5 4l4 4-4 4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
    </form>
  );
}
