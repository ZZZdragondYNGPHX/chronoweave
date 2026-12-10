export function AstrolabeLogo({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.65"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9.2" stroke-dasharray="2 2.2" opacity="0.68" />
      <circle cx="12" cy="12" r="5.4" />
      <path d="M12 2.5v3.1M12 18.4v3.1M2.5 12h3.1M18.4 12h3.1" />
      <circle cx="12" cy="12" r="1.75" fill="currentColor" />
      <circle cx="17.2" cy="7.2" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="7.3" cy="16.4" r="1.15" fill="currentColor" stroke="none" />
    </svg>
  );
}
