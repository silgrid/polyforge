// The host's Bundle version; the version popover shows the client's too.
export function BrandVersion({ installed }: { installed: string }) {
  return <small className="shell-brand-version">{installed}</small>;
}
