// The brand's version line (App.tsx): the host's Bundle version. The version popover shows the client's too.
export function BrandVersion({ installed }: { installed: string }) {
  return <small className="shell-brand-version">{installed}</small>;
}
