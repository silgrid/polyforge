
## v0.3.0, local identification of development Bundle candidates (polyforge#496, rc.4)

`tools/release/dev-release.sh bundle --channel dev --version 0.3.0-rc.4.dev.1 --dry-run` only identifies the candidate. It does not read release configuration or run any release step. Publishing these candidates remains disabled; the existing `/channels/dev` is not their destination. An independent local Bundle distributor can sign and verify both architectures and the index, activate a local file target, and resume or restore pointers without network access. Real publishing is still disabled. Existing RC, legacy development builds and test rehearsals are unchanged. No migration is required.
